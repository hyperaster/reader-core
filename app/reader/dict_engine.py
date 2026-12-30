"""Managed offline SQLite dictionary engine for ZH, EN, and JA lookups."""
from __future__ import annotations

import csv
import gzip
import io
import json
import logging
import os
import re
import shutil
import sqlite3
import threading
import time
import unicodedata
import zipfile
from collections import deque
from contextlib import closing
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Iterable, Iterator

from .. import config, db
from ..core.stream_download import apply_github_mirror, download_file

logger = logging.getLogger(__name__)

_UA = "ReaderHub-Dict/1.0"
_LANGS = ("zh", "en", "ja")
_LABELS = {"zh": "中文词典", "en": "英语双解词典", "ja": "日语词典"}
_SOURCES = {
    "zh": "chinese-xinhua (word/ci/idiom) + Kaikki zhwiktionary 汉语",
    "en": "ECDICT + Kaikki zhwiktionary 英语 + Kaikki English Wiktionary",
    "ja": "Kaikki jawiktionary 日本語 + zhwiktionary 日语 + English Wiktionary (Japanese) + Kanjium accents",
}
_ZH_URLS = {
    "word": "https://github.com/pwxcoo/chinese-xinhua/raw/master/data/word.json",
    "ci": "https://github.com/pwxcoo/chinese-xinhua/raw/master/data/ci.json",
    "idiom": "https://github.com/pwxcoo/chinese-xinhua/raw/master/data/idiom.json",
}
_ZH_WIKI_URL = (
    "https://kaikki.org/zhwiktionary/%E6%B1%89%E8%AF%AD/"
    "kaikki.org-dictionary-%E6%B1%89%E8%AF%AD.jsonl.gz"
)
_EN_URLS = (
    ("ecdict.csv",
     "https://github.com/skywind3000/ECDICT/raw/master/ecdict.csv"),
    ("ecdict-sqlite-28.zip",
     "https://github.com/skywind3000/ECDICT/releases/download/1.0.28/ecdict-sqlite-28.zip"),
    ("ecdict.mini.csv",
     "https://github.com/skywind3000/ECDICT/raw/master/ecdict.mini.csv"),
)
_EN_ZH_WIKI_URL = (
    "https://kaikki.org/zhwiktionary/%E8%8B%B1%E8%AF%AD/"
    "kaikki.org-dictionary-%E8%8B%B1%E8%AF%AD.jsonl.gz"
)
_EN_DICT_URL = (
    "https://kaikki.org/dictionary/English/"
    "kaikki.org-dictionary-English.jsonl.gz"
)
_JA_JP_URL = (
    "https://kaikki.org/jawiktionary/%E6%97%A5%E6%9C%AC%E8%AA%9E/"
    "kaikki.org-dictionary-%E6%97%A5%E6%9C%AC%E8%AA%9E.jsonl.gz"
)
_JA_ZH_URL = (
    "https://kaikki.org/zhwiktionary/%E6%97%A5%E8%AF%AD/"
    "kaikki.org-dictionary-%E6%97%A5%E8%AF%AD.jsonl.gz"
)
_JA_EN_DICT_URL = (
    "https://kaikki.org/dictionary/Japanese/"
    "kaikki.org-dictionary-Japanese.jsonl.gz"
)
_JA_ACCENTS_URL = (
    "https://github.com/mifunetoshiro/kanjium/raw/master/"
    "data/source_files/raw/accents.txt"
)
_CHUNK = 64 * 1024
_MAX_ENTRIES = 6
_MAX_EXAMPLES = 3
_MAX_EXAMPLE_CHARS = 220
_MAX_PHRASE_WORDS = 7
_ACTIVE_STATES = ("downloading", "building")

_TABLES_SQL = """
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  headword TEXT NOT NULL,
  normalized TEXT NOT NULL,
  reading TEXT DEFAULT '',
  pitch TEXT DEFAULT '',
  pos TEXT DEFAULT '',
  source_name TEXT DEFAULT '',
  sections_json TEXT NOT NULL,
  freq INTEGER DEFAULT 0,
  is_phrase INTEGER DEFAULT 0
);
CREATE TABLE forms (
  form TEXT NOT NULL,
  lemma TEXT NOT NULL
);
CREATE TABLE phrases (
  phrase TEXT NOT NULL,
  normalized TEXT NOT NULL,
  first_token TEXT NOT NULL,
  word_count INTEGER NOT NULL DEFAULT 1,
  headword TEXT NOT NULL
);
"""
_INDEXES_SQL = """
CREATE INDEX IF NOT EXISTS idx_entries_headword ON entries(headword);
CREATE INDEX IF NOT EXISTS idx_entries_norm ON entries(normalized);
CREATE INDEX IF NOT EXISTS idx_entries_reading ON entries(reading);
CREATE INDEX IF NOT EXISTS idx_forms_form ON forms(form);
CREATE INDEX IF NOT EXISTS idx_phrases_first ON phrases(first_token);
CREATE INDEX IF NOT EXISTS idx_phrases_norm ON phrases(normalized);
"""

_lang_locks = {lang: threading.RLock() for lang in _LANGS}
_lang_state: dict[str, dict[str, Any]] = {
    lang: {"state": "idle", "progress_pct": 0, "stage": "", "error": ""}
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


def _download_source(
    url: str,
    name: str,
    dst: Path,
    proxy_url: str,
    mirror: str,
    on_progress: Callable[[int, int], None] | None = None,
    *,
    max_retries: int = 5,
    expected_kind: str = "",
) -> None:
    try:
        download_file(
            url,
            dst,
            proxy_url=proxy_url,
            mirror=mirror,
            user_agent=_UA,
            on_progress=on_progress,
            max_retries=max_retries,
            expected_kind=expected_kind,
        )
    except Exception as exc:
        detail = _short_error(exc, proxy_url)
        raise RuntimeError(f"下载 {name} 失败: {detail}") from exc


def _extract_sqlite_member(archive: Path, dst: Path) -> None:
    if not zipfile.is_zipfile(archive):
        raise RuntimeError("ECDICT 下载文件不是有效的 ZIP 归档")
    with zipfile.ZipFile(archive) as zf:
        candidate = None
        for info in zf.infolist():
            if not info.filename.lower().endswith((".db", ".sqlite", ".sqlite3")):
                continue
            if "\\" in info.filename or "\x00" in info.filename:
                raise RuntimeError("ECDICT ZIP 存在不安全路径")
            name = PurePosixPath(info.filename)
            if name.is_absolute() or ".." in name.parts:
                raise RuntimeError("ECDICT ZIP 存在不安全路径")
            if ((info.external_attr >> 16) & 0xF000) == 0xA000:
                raise RuntimeError("ECDICT ZIP 存在符号链接")
            if Path(info.filename).name == "stardict.db" or candidate is None:
                candidate = info
        if candidate is None:
            raise RuntimeError("ECDICT ZIP 中未找到 SQLite 数据库")
        dst.unlink(missing_ok=True)
        with zf.open(candidate) as src, dst.open("wb") as out:
            shutil.copyfileobj(src, out, _CHUNK)


_KANA_RE = re.compile(r"[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]")
_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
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


def _is_kana(value: str) -> bool:
    return bool(_KANA_RE.search(unicodedata.normalize("NFKC", str(value or ""))))


def _clean_text(value: Any) -> str:
    text = str(value or "").replace("\x00", "")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return text.strip()


def _dedupe_strings(values: Iterable[Any]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for value in values:
        item = _clean_text(value)
        if item and item not in seen:
            seen.add(item)
            out.append(item)
    return out


def _split_items(value: Any) -> list[str]:
    text = _clean_text(value)
    if not text:
        return []
    return _dedupe_strings(line.strip() for line in text.splitlines() if line.strip())


def _make_section(label: str, pos: str, items: Iterable[Any]) -> dict[str, Any]:
    return {
        "label": label,
        "pos": str(pos or ""),
        "items": _dedupe_strings(items),
    }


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
        if not text:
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


def _dedupe_senses(
    senses: Iterable[dict[str, Any]],
    *,
    limit: int = _MAX_EXAMPLES,
) -> list[dict[str, Any]]:
    merged: list[dict[str, Any]] = []
    by_key: dict[str, int] = {}
    for sense in senses:
        if not isinstance(sense, dict):
            continue
        gloss = _clean_text(sense.get("gloss"))
        examples = list(sense.get("examples") or [])
        if not gloss and not examples:
            continue
        key = " ".join(gloss.casefold().split())
        if key and key in by_key:
            existing = merged[by_key[key]]
            combined = _clean_examples(
                [*existing.get("examples", []), *examples], limit=limit
            )
            existing["examples"] = combined
            continue
        item: dict[str, Any] = {
            "gloss": gloss,
            "examples": _clean_examples(examples, limit=limit),
        }
        if key:
            by_key[key] = len(merged)
        merged.append(item)
    return merged


def _make_rich_section(
    label: str,
    pos: str,
    senses: Iterable[Any],
) -> dict[str, Any] | None:
    cleaned: list[dict[str, Any]] = []
    for raw in senses:
        if isinstance(raw, dict):
            cleaned.append(raw)
        elif isinstance(raw, str):
            cleaned.append({"gloss": raw, "examples": []})
    merged = _dedupe_senses(cleaned)
    if not merged:
        return None
    return {
        "label": label,
        "pos": str(pos or ""),
        "items": merged,
    }


def _sections_json(sections: Iterable[dict[str, Any] | None]) -> str:
    cleaned = [sec for sec in sections if sec and sec.get("items")]
    return json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))


def _phrase_parts(
    phrase: str, normalized: str, lang: str
) -> tuple[str, str, str, int, str]:
    if lang == "en":
        tokens = normalized.split()
        first_token = tokens[0] if tokens else normalized
        word_count = len(tokens) if len(tokens) > 1 else 1
    else:
        first_token = normalized[:2] if len(normalized) >= 2 else normalized
        word_count = max(1, len(normalized.split()))
    return phrase, normalized, first_token, word_count, phrase


def _en_phrase_word_count(headword: str) -> int:
    parts = [part for part in str(headword or "").strip().split() if part]
    if len(parts) < 2 or len(parts) > _MAX_PHRASE_WORDS:
        return 0
    return len(parts)


_JA_PHRASE_POS = {
    "phrase", "idiom", "proverb", "expression", "prep_phrase",
}
_JA_NO_PHRASE_POS = {
    "romanization", "soft-redirect", "character", "syllable", "punct",
    "symbol", "name", "affix", "prefix", "suffix", "root", "infix",
    "postp", "contraction", "combining_form",
}


def _ja_phrase_word(headword: str, pos: str) -> bool:
    normalized = _normalize_key(headword, "ja")
    if len(normalized) < 3:
        return False
    if not (_KANA_RE.search(normalized) or _CJK_RE.search(normalized)):
        return False
    pos_key = str(pos or "").strip().lower()
    if pos_key in _JA_PHRASE_POS:
        return True
    if pos_key in _JA_NO_PHRASE_POS:
        return False
    return True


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


def _gloss_key(value: Any) -> str:
    text = unicodedata.normalize("NFKC", _clean_text(value))
    return " ".join(text.casefold().split())


def _gloss_matches(left: str, right: str) -> bool:
    a = _gloss_key(left)
    b = _gloss_key(right)
    if not a or not b:
        return False
    if a == b:
        return True
    if min(len(a), len(b)) >= 12 and (a in b or b in a):
        return True
    return False


def _sections_to_rich(
    sections: Iterable[dict[str, Any]],
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for section in sections:
        items: list[dict[str, Any]] = []
        for item in section.get("items") or []:
            if isinstance(item, dict):
                gloss = _clean_text(item.get("gloss"))
                if not gloss:
                    continue
                items.append({
                    "gloss": gloss,
                    "examples": _clean_examples(item.get("examples") or []),
                })
            elif isinstance(item, str) and item.strip():
                items.append({"gloss": item.strip(), "examples": []})
        if items:
            out.append({
                "label": str(section.get("label") or ""),
                "pos": str(section.get("pos") or ""),
                "items": items,
            })
    return out


def _merge_senses_into_sections(
    sections: list[dict[str, Any]],
    label: str,
    pos: str,
    senses: Iterable[dict[str, Any]],
    *,
    append_without_examples: bool = False,
) -> bool:
    """Merge per-sense examples (and optionally new senses) into sections."""
    changed = False
    target: dict[str, Any] | None = None
    for section in sections:
        if section.get("label") == label:
            target = section
            break
    clean_senses = _dedupe_senses(senses)
    if not clean_senses:
        return False
    if target is None:
        target = {"label": label, "pos": str(pos or ""), "items": []}
        sections.append(target)
    items: list[dict[str, Any]] = target["items"]
    for sense in clean_senses:
        gloss = str(sense.get("gloss") or "")
        examples = _clean_examples(sense.get("examples") or [])
        if not gloss and not examples:
            continue
        match: dict[str, Any] | None = None
        for item in items:
            if _gloss_matches(str(item.get("gloss") or ""), gloss):
                match = item
                break
        if match is not None:
            if examples:
                merged = _clean_examples(
                    [*match.get("examples", []), *examples]
                )
                if merged != match.get("examples", []):
                    match["examples"] = merged
                    changed = True
            continue
        if examples or append_without_examples:
            items.append({"gloss": gloss, "examples": examples})
            changed = True
    if not target["items"]:
        sections.remove(target)
    return changed


def _create_tables(conn: sqlite3.Connection) -> None:
    conn.executescript(_TABLES_SQL)


def _create_indexes(conn: sqlite3.Connection) -> None:
    conn.executescript(_INDEXES_SQL)


def _create_schema(conn: sqlite3.Connection) -> None:
    _create_tables(conn)
    _create_indexes(conn)


def _insert_batches(
    conn: sqlite3.Connection, sql: str, rows: Iterable[tuple[Any, ...]],
    batch_size: int = 2000,
) -> None:
    batch: list[tuple[Any, ...]] = []
    for row in rows:
        batch.append(row)
        if len(batch) >= batch_size:
            conn.executemany(sql, batch)
            batch.clear()
    if batch:
        conn.executemany(sql, batch)


_INSERT_ENTRY_SQL = (
    "INSERT INTO entries (headword, normalized, reading, pitch, pos, "
    "source_name, sections_json, freq, is_phrase) "
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
)
_INSERT_PHRASE_SQL = (
    "INSERT INTO phrases (phrase, normalized, first_token, word_count, "
    "headword) VALUES (?, ?, ?, ?, ?)"
)


def _finalize_db(
    conn: sqlite3.Connection,
    lang: str,
    entry_count: int,
    sources: str,
    phrase_count: int = 0,
    warnings: list[str] | None = None,
) -> None:
    conn.commit()
    _create_indexes(conn)
    now = str(int(time.time()))
    meta = (
        ("schema_version", "2"),
        ("lang", lang),
        ("entry_count", str(entry_count)),
        ("phrase_count", str(phrase_count)),
        ("updated_at", now),
        ("sources", sources),
        ("warnings_json", json.dumps(warnings or [], ensure_ascii=False)),
    )
    conn.executemany(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", meta
    )
    conn.commit()


def _open_build_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    db_path.unlink(missing_ok=True)
    conn = sqlite3.connect(db_path, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=OFF")
    conn.execute("PRAGMA synchronous=OFF")
    conn.execute("PRAGMA temp_store=MEMORY")
    _create_tables(conn)
    conn.commit()
    return conn


def _iter_json_array(path: Path) -> Iterator[Any]:
    text = Path(path).read_text(encoding="utf-8-sig")
    decoder = json.JSONDecoder()
    idx = 0
    size = len(text)
    while idx < size and text[idx].isspace():
        idx += 1
    if idx >= size:
        return
    if text[idx] != "[":
        value, _ = decoder.raw_decode(text, idx)
        yield value
        return
    idx += 1
    while idx < size:
        while idx < size and text[idx].isspace():
            idx += 1
        if idx >= size or text[idx] == "]":
            break
        value, idx = decoder.raw_decode(text, idx)
        yield value
        while idx < size and text[idx].isspace():
            idx += 1
        if idx < size and text[idx] == ",":
            idx += 1
        elif idx < size and text[idx] == "]":
            break
        else:
            raise ValueError(f"JSON 数组格式错误: {path}")


def _lang_code_matches(record: dict[str, Any], lang: str) -> bool:
    code = str(record.get("lang_code") or "").strip().lower()
    if not code:
        return True
    aliases = {
        "zh": {"zh", "zho", "chi"},
        "en": {"en", "eng"},
        "ja": {"ja", "jpn"},
    }[lang]
    return code in aliases


def _kaikki_senses(
    record: dict[str, Any], *, split_combined: bool = False
) -> list[dict[str, Any]]:
    """Extract rich per-sense glosses and structured examples from Kaikki."""
    out: list[dict[str, Any]] = []
    for sense in record.get("senses") or []:
        if not isinstance(sense, dict):
            continue
        glosses = sense.get("glosses") or sense.get("raw_glosses") or []
        gloss = "；".join(_dedupe_strings(glosses))
        raw_examples: list[dict[str, str]] = []
        for raw in sense.get("examples") or []:
            if not isinstance(raw, dict):
                continue
            text = _clean_text(raw.get("text") or raw.get("example") or "")
            if not text:
                continue
            translation = _clean_text(raw.get("translation") or "")
            if split_combined and not translation and "\u3000" in text:
                left, right = text.split("\u3000", 1)
                if left.strip() and right.strip():
                    text, translation = left.strip(), right.strip()
            reading = _clean_text(
                raw.get("roman") or raw.get("reading") or ""
            )
            raw_examples.append({
                "text": text,
                "translation": translation,
                "reading": reading,
            })
        examples = _clean_examples(raw_examples)
        if not gloss and not examples:
            continue
        out.append({"gloss": gloss, "examples": examples})
    return _dedupe_senses(out)


def _wiki_is_phrase(headword: str, pos: str, lang: str) -> bool:
    pos_key = str(pos or "").strip().lower()
    normalized = _normalize_key(headword, lang)
    if lang == "zh":
        return (
            pos_key in ("phrase", "idiom", "proverb", "expression")
            and len(normalized) >= 3
        )
    if lang == "en":
        return bool(
            _en_phrase_word_count(headword)
            and pos_key not in (
                "name", "character", "punct", "symbol",
                "romanization", "soft-redirect",
            )
        )
    return _ja_phrase_word(headword, pos)


def _group_wiki_records(
    records: Iterable[dict[str, Any]],
    lang: str,
    *,
    split_combined: bool = False,
) -> dict[str, list[dict[str, Any]]]:
    groups: dict[str, list[dict[str, Any]]] = {}
    for record in records:
        if not isinstance(record, dict) or not _lang_code_matches(record, lang):
            continue
        headword = _clean_text(record.get("word"))
        if not headword or len(headword) > 80:
            continue
        pos = _clean_text(record.get("pos") or record.get("pos_title"))
        senses = _kaikki_senses(record, split_combined=split_combined)
        if not senses:
            continue
        normalized = _normalize_key(headword, lang)
        if not normalized:
            continue
        groups.setdefault(normalized, []).append({
            "headword": headword,
            "normalized": normalized,
            "pos": pos,
            "senses": senses,
            "is_phrase": _wiki_is_phrase(headword, pos, lang),
        })
    return groups


def _iter_wiki_source(
    records: Iterable[dict[str, Any]] | None,
    path: Path | None,
    *,
    paths: Iterable[Path] | None = None,
) -> Iterable[dict[str, Any]]:
    if records is not None:
        return records
    source_paths: list[Path] = []
    if path is not None:
        source_paths.append(Path(path))
    if paths is not None:
        source_paths.extend(Path(item) for item in paths)
    if not source_paths:
        return ()

    def rows() -> Iterator[dict[str, Any]]:
        for source_path in source_paths:
            yield from _iter_kaikki_jsonl(source_path)

    return rows()


def build_zh_database(
    db_path: Path,
    *,
    word_rows: Iterable[dict[str, Any]] | None = None,
    ci_rows: Iterable[dict[str, Any]] | None = None,
    idiom_rows: Iterable[dict[str, Any]] | None = None,
    word_path: Path | None = None,
    ci_path: Path | None = None,
    idiom_path: Path | None = None,
    wiki_records: Iterable[dict[str, Any]] | None = None,
    wiki_path: Path | None = None,
    kaikki_records: Iterable[dict[str, Any]] | None = None,
    kaikki_path: Path | None = None,
    warnings: list[str] | None = None,
    on_progress: Callable[[int, int, str], None] | None = None,
) -> int:
    """Build a Chinese dictionary with rich senses, examples, and phrases."""
    conn = _open_build_db(db_path)
    count = 0
    phrase_count = 0
    entry_batch: list[tuple[Any, ...]] = []
    phrase_batch: list[tuple[Any, ...]] = []
    phrase_seen: set[str] = set()
    last_emit = 0.0

    def emit_progress(done: float, stage: str, *, force: bool = False) -> None:
        nonlocal last_emit
        if on_progress is None:
            return
        now = time.monotonic()
        if not force and now - last_emit < 0.5:
            return
        last_emit = now
        on_progress(max(0, min(100, int(done))), 100, stage)

    def flush() -> None:
        nonlocal phrase_count
        if entry_batch:
            conn.executemany(_INSERT_ENTRY_SQL, entry_batch)
            entry_batch.clear()
        if phrase_batch:
            conn.executemany(_INSERT_PHRASE_SQL, phrase_batch)
            phrase_count += len(phrase_batch)
            phrase_batch.clear()

    def queue_phrase(phrase: str, normalized: str, is_phrase: int) -> None:
        if not is_phrase or normalized in phrase_seen:
            return
        phrase_seen.add(normalized)
        phrase_batch.append(_phrase_parts(phrase, normalized, "zh"))

    try:
        emit_progress(0, "构建中文词典", force=True)
        raw_wiki_source = _iter_wiki_source(
            wiki_records if wiki_records is not None else kaikki_records,
            wiki_path if wiki_path is not None else kaikki_path,
        )
        wiki_seen = 0

        def progress_wiki_source() -> Iterator[dict[str, Any]]:
            nonlocal wiki_seen
            for record in raw_wiki_source:
                wiki_seen += 1
                if wiki_seen % 500 == 0:
                    emit_progress(
                        20 * min(wiki_seen / 50000.0, 0.95),
                        "解析 Kaikki 汉语词典",
                    )
                yield record

        wiki_groups = _group_wiki_records(
            progress_wiki_source(), "zh"
        )
        emit_progress(20, "已整理 Kaikki 汉语词典", force=True)
        wiki_consumed: set[str] = set()
        sources = (
            (
                "word",
                word_rows if word_rows is not None else (
                    _iter_json_array(word_path)
                    if word_path is not None else ()
                ),
                20, 45, 12000,
            ),
            (
                "ci",
                ci_rows if ci_rows is not None else (
                    _iter_json_array(ci_path)
                    if ci_path is not None else ()
                ),
                45, 68, 25000,
            ),
            (
                "idiom",
                idiom_rows if idiom_rows is not None else (
                    _iter_json_array(idiom_path)
                    if idiom_path is not None else ()
                ),
                68, 82, 25000,
            ),
        )
        for kind, iterable, start_pct, end_pct, expected in sources:
            emit_progress(start_pct, f"构建 chinese-xinhua {kind}", force=True)
            seen = 0
            for record in iterable:
                seen += 1
                if seen % 500 == 0:
                    fraction = min(seen / float(expected), 0.95)
                    emit_progress(
                        start_pct + (end_pct - start_pct) * fraction,
                        f"构建 chinese-xinhua {kind}",
                    )
                if not isinstance(record, dict):
                    continue
                headword = _clean_text(
                    record.get("word") if kind != "ci" else record.get("ci")
                )
                items = _split_items(record.get("explanation"))
                if not headword or not items:
                    continue
                reading = _clean_text(record.get("pinyin"))
                normalized = _normalize_key(headword, "zh")
                idiom_example: list[dict[str, str]] = []
                if kind == "idiom" and record.get("example"):
                    idiom_example = _clean_examples([record.get("example")])
                senses = [
                    {
                        "gloss": item,
                        "examples": idiom_example if idx == 0 else [],
                    }
                    for idx, item in enumerate(items)
                ]
                sections: list[dict[str, Any]] = []
                section = _make_rich_section("中文释义", "", senses)
                if section:
                    sections.append(section)
                if normalized in wiki_groups and normalized not in wiki_consumed:
                    wiki_consumed.add(normalized)
                    for group in wiki_groups[normalized]:
                        _merge_senses_into_sections(
                            sections, "中文释义", group["pos"],
                            group["senses"], append_without_examples=True,
                        )
                if not sections:
                    continue
                is_phrase = (
                    1 if kind == "idiom" and len(normalized) >= 3 else 0
                )
                entry_batch.append((
                    headword, normalized, reading, "", "", "chinese-xinhua",
                    _sections_json(sections), 0, is_phrase,
                ))
                queue_phrase(headword, normalized, is_phrase)
                count += 1
                if len(entry_batch) >= 2000 or len(phrase_batch) >= 2000:
                    flush()
            emit_progress(end_pct, f"已完成 chinese-xinhua {kind}", force=True)
        wiki_entries = [
            (normalized, groups)
            for normalized, groups in wiki_groups.items()
            if normalized not in wiki_consumed
        ]
        wiki_total = max(1, len(wiki_entries))
        emit_progress(82, "构建 Kaikki 汉语词典词条", force=True)
        for index, (normalized, groups) in enumerate(wiki_entries, 1):
            if index % 500 == 0:
                emit_progress(
                    82 + 17 * index / wiki_total,
                    "构建 Kaikki 汉语词典词条",
                )
            combined: list[dict[str, Any]] = []
            is_phrase = 0
            for group in groups:
                combined = _dedupe_senses([*combined, *group["senses"]])
                if group["is_phrase"]:
                    is_phrase = 1
            headword = groups[0]["headword"]
            pos = groups[0]["pos"]
            section = _make_rich_section("中文释义", pos, combined)
            if not section:
                continue
            entry_batch.append((
                headword, normalized, "", "", pos, "zhwiktionary",
                _sections_json((section,)), 0, is_phrase,
            ))
            queue_phrase(headword, normalized, is_phrase)
            count += 1
            if len(entry_batch) >= 2000 or len(phrase_batch) >= 2000:
                flush()
        flush()
        emit_progress(100, "中文词典构建完成", force=True)
        _finalize_db(
            conn, "zh", count, _SOURCES["zh"], phrase_count,
            warnings=warnings,
        )
        return count
    finally:
        conn.close()


def _ecdict_freq(bnc: Any, frq: Any) -> int:
    ranks: list[int] = []
    for raw in (bnc, frq):
        try:
            value = int(str(raw).strip())
        except (TypeError, ValueError):
            continue
        if value > 0:
            ranks.append(value)
    if not ranks:
        return 0
    return max(0, 1_000_000 - min(ranks))


def _parse_ecdict_exchange(
    headword: str, exchange: Any
) -> list[tuple[str, str]]:
    pairs: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()

    def add(form: str, lemma: str) -> None:
        pair = (_strip_trailing_punct(form), _strip_trailing_punct(lemma))
        if pair[0] and pair[1] and pair not in seen:
            seen.add(pair)
            pairs.append(pair)

    for part in str(exchange or "").split("/"):
        code, sep, raw_value = part.partition(":")
        code = code.strip()
        value = raw_value.strip()
        if not sep or not code or not value:
            continue
        if code == "0":
            add(headword, value)
        elif code != "1":
            add(value, headword)
    return pairs


def _iter_ecdict_sqlite(path: Path) -> Iterator[dict[str, Any]]:
    uri = Path(path).resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=10)
    try:
        tables = [
            str(row[0])
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            )
        ]
        table = "stardict" if "stardict" in tables else next(
            (name for name in tables if not name.startswith("sqlite_")), ""
        )
        if not table:
            raise RuntimeError("ECDICT SQLite 中未找到词条表")
        qtable = '"' + table.replace('"', '""') + '"'
        columns = {
            str(row[1])
            for row in conn.execute(f"PRAGMA table_info({qtable})")
        }
        if "word" not in columns:
            raise RuntimeError("ECDICT SQLite 缺少 word 字段")
        selected = (
            "word", "phonetic", "definition", "translation",
            "pos", "bnc", "frq", "exchange",
        )
        exprs = ", ".join(
            ('"' + name + '"') if name in columns else f"'' AS \"{name}\""
            for name in selected
        )
        for row in conn.execute(f"SELECT {exprs} FROM {qtable}"):
            yield dict(zip(selected, row))
    finally:
        conn.close()


def _iter_ecdict_csv(path: Path) -> Iterator[dict[str, Any]]:
    with Path(path).open(
        "r", encoding="utf-8-sig", errors="replace", newline=""
    ) as handle:
        reader = csv.DictReader(handle)
        for row in reader:
            yield row


_EN_EXAMPLE_POS = {
    "phrase", "idiom", "proverb", "verb", "adj", "noun", "adv", "prep_phrase",
}
_EN_NO_PHRASE_POS = {
    "name", "character", "symbol", "punct", "romanization", "soft-redirect",
    "suffix", "prefix",
}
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


def _kaikki_ipa(record: dict[str, Any]) -> str:
    for sound in record.get("sounds") or []:
        if not isinstance(sound, dict):
            continue
        ipa = _clean_text(sound.get("ipa"))
        if ipa and len(ipa) <= 64:
            return ipa
    return ""


def _en_find_entries(
    conn: sqlite3.Connection, normalized: str, select_sql: str, limit: int = 4
) -> list[sqlite3.Row]:
    return list(conn.execute(
        f"{select_sql} WHERE normalized = ? ORDER BY id ASC LIMIT ?",
        (normalized, limit),
    ))


def _merge_row_sections(
    conn: sqlite3.Connection,
    row: sqlite3.Row,
    label: str,
    pos: str,
    senses: Iterable[dict[str, Any]],
) -> bool:
    sections = _sections_to_rich(
        _decode_sections(row["sections_json"], str(row["pos"] or ""))
    )
    changed = _merge_senses_into_sections(
        sections, label, pos, senses, append_without_examples=False
    )
    if not changed:
        return False
    conn.execute(
        "UPDATE entries SET sections_json = ? WHERE id = ?",
        (_sections_json(sections), int(row["id"])),
    )
    return True


def _ensure_phrase_row(
    conn: sqlite3.Connection,
    phrase: str,
    normalized: str,
    lang: str,
    seen: set[str],
) -> int:
    if not phrase or not normalized or normalized in seen:
        return 0
    seen.add(normalized)
    conn.execute(
        _INSERT_PHRASE_SQL, _phrase_parts(phrase, normalized, lang)
    )
    return 1


def _stream_en_dict_enrichment(
    conn: sqlite3.Connection,
    source: Iterable[dict[str, Any]],
    *,
    select_sql: str,
    phrase_seen: set[str],
    on_progress: Callable[[int, int, str], None] | None = None,
) -> tuple[int, int]:
    """Stream English Wiktionary records for examples and phrasal entries."""
    added_entries = 0
    added_phrases = 0
    processed = 0
    stage = "解析 Kaikki 英语词典示例与短语"
    if on_progress:
        on_progress(0, 1, stage)
    for record in source:
        processed += 1
        if processed % 20000 == 0:
            conn.commit()
        if not isinstance(record, dict) or not _lang_code_matches(record, "en"):
            continue
        headword = _clean_text(record.get("word"))
        if not headword or len(headword) > 80:
            continue
        normalized = _normalize_key(headword, "en")
        if not normalized:
            continue
        pos = _clean_text(record.get("pos") or record.get("pos_title"))
        pos_key = pos.strip().lower()
        is_multiword = bool(_en_phrase_word_count(headword))
        if not (
            " " in headword or pos_key in _EN_EXAMPLE_POS or not pos_key
        ):
            continue
        senses = _kaikki_senses(record)
        if not senses:
            continue
        has_examples = any(sense.get("examples") for sense in senses)
        phrase_like = (
            pos_key in ("phrase", "idiom", "proverb", "prep_phrase")
            and len(normalized) >= 3
        ) or (is_multiword and pos_key not in _EN_NO_PHRASE_POS)
        rows = _en_find_entries(conn, normalized, select_sql)
        if rows:
            if phrase_like:
                for row in rows:
                    if not int(row["is_phrase"] or 0):
                        conn.execute(
                            "UPDATE entries SET is_phrase = 1 WHERE id = ?",
                            (int(row["id"]),),
                        )
                added_phrases += _ensure_phrase_row(
                    conn, headword, normalized, "en", phrase_seen
                )
            if has_examples:
                for row in rows:
                    _merge_row_sections(
                        conn, row, "英英释义", str(row["pos"] or pos), senses
                    )
            continue
        if not phrase_like:
            continue
        sections = [_make_rich_section("英英释义", pos, senses)]
        conn.execute(_INSERT_ENTRY_SQL, (
            headword, normalized, _kaikki_ipa(record), "", pos,
            "Kaikki English Wiktionary", _sections_json(sections), 0, 1,
        ))
        added_entries += 1
        added_phrases += _ensure_phrase_row(
            conn, headword, normalized, "en", phrase_seen
        )
    if on_progress:
        on_progress(1, 1, stage)
    return added_entries, added_phrases


def _build_en_base_entries(
    conn: sqlite3.Connection,
    source: Iterable[dict[str, Any]],
    wiki_groups: dict[str, list[dict[str, Any]]],
) -> tuple[int, int, set[str]]:
    count = 0
    phrase_count = 0
    entry_batch: list[tuple[Any, ...]] = []
    form_batch: list[tuple[str, str]] = []
    phrase_batch: list[tuple[Any, ...]] = []
    phrase_seen: set[str] = set()
    wiki_consumed: set[str] = set()

    def flush() -> None:
        nonlocal phrase_count
        if entry_batch:
            conn.executemany(_INSERT_ENTRY_SQL, entry_batch)
            entry_batch.clear()
        if form_batch:
            conn.executemany(
                "INSERT INTO forms (form, lemma) VALUES (?, ?)", form_batch
            )
            form_batch.clear()
        if phrase_batch:
            conn.executemany(_INSERT_PHRASE_SQL, phrase_batch)
            phrase_count += len(phrase_batch)
            phrase_batch.clear()

    def queue_phrase(headword: str, normalized: str, is_phrase: int) -> None:
        if not is_phrase or normalized in phrase_seen:
            return
        phrase_seen.add(normalized)
        phrase_batch.append(_phrase_parts(headword, normalized, "en"))

    def merge_wiki(
        sections: list[dict[str, Any]], normalized: str
    ) -> None:
        if normalized in wiki_groups and normalized not in wiki_consumed:
            wiki_consumed.add(normalized)
            for group in wiki_groups[normalized]:
                _merge_senses_into_sections(
                    sections, "英中释义", group["pos"],
                    group["senses"], append_without_examples=True,
                )

    for record in source:
        if not isinstance(record, dict):
            continue
        headword = _clean_text(record.get("word"))
        if not headword:
            continue
        normalized = _normalize_key(headword, "en")
        reading = _clean_text(record.get("phonetic"))
        pos = _clean_text(record.get("pos"))
        sections: list[dict[str, Any]] = []
        for label, key in (
            ("英中释义", "translation"), ("英英释义", "definition")
        ):
            glosses = _split_items(record.get(key))
            section = _make_rich_section(
                label, pos,
                [{"gloss": item, "examples": []} for item in glosses],
            )
            if section:
                sections.append(section)
        merge_wiki(sections, normalized)
        is_phrase = 1 if _en_phrase_word_count(headword) else 0
        entry_batch.append((
            headword, normalized, reading, "", pos, "ECDICT",
            _sections_json(sections),
            _ecdict_freq(record.get("bnc"), record.get("frq")),
            is_phrase,
        ))
        queue_phrase(headword, normalized, is_phrase)
        count += 1
        for form, lemma in _parse_ecdict_exchange(
            headword, record.get("exchange")
        ):
            norm_form = _normalize_key(form, "en")
            if norm_form and norm_form != _normalize_key(lemma, "en"):
                form_batch.append((norm_form, lemma))
        if len(entry_batch) >= 2000 or len(form_batch) >= 4000:
            flush()

    for normalized, groups in wiki_groups.items():
        if normalized in wiki_consumed:
            continue
        headword = groups[0]["headword"]
        pos = groups[0]["pos"]
        sections = []
        is_phrase = 0
        for group in groups:
            _merge_senses_into_sections(
                sections, "英中释义", group["pos"],
                group["senses"], append_without_examples=True,
            )
            if group["is_phrase"]:
                is_phrase = 1
        if not sections:
            continue
        if (
            _en_phrase_word_count(headword)
            and str(pos).strip().lower() not in _EN_NO_PHRASE_POS
        ):
            is_phrase = 1
        entry_batch.append((
            headword, normalized, "", "", pos, "Kaikki zhwiktionary",
            _sections_json(sections), 0, is_phrase,
        ))
        queue_phrase(headword, normalized, is_phrase)
        count += 1
        if len(entry_batch) >= 2000 or len(phrase_batch) >= 2000:
            flush()
    flush()
    return count, phrase_count, phrase_seen


def build_en_database(
    db_path: Path,
    *,
    rows: Iterable[dict[str, Any]] | None = None,
    sqlite_path: Path | None = None,
    csv_path: Path | None = None,
    wiki_records: Iterable[dict[str, Any]] | None = None,
    wiki_path: Path | None = None,
    wiki_paths: Iterable[Path] | None = None,
    dict_records: Iterable[dict[str, Any]] | None = None,
    dict_path: Path | None = None,
    kaikki_records: Iterable[dict[str, Any]] | None = None,
    kaikki_path: Path | None = None,
    kaikki_paths: Iterable[Path] | None = None,
    en_records: Iterable[dict[str, Any]] | None = None,
    en_path: Path | None = None,
    warnings: list[str] | None = None,
    on_progress: Callable[[int, int, str], None] | None = None,
) -> int:
    """Build a rich EN dictionary from ECDICT and Kaikki Wiktionary data."""
    conn = _open_build_db(db_path)
    source: Iterable[dict[str, Any]]
    if rows is not None:
        source = rows
    elif sqlite_path is not None:
        source = _iter_ecdict_sqlite(sqlite_path)
    elif csv_path is not None:
        source = _iter_ecdict_csv(csv_path)
    else:
        source = ()
    wiki_rec = wiki_records if wiki_records is not None else kaikki_records
    wiki_p = wiki_path if wiki_path is not None else kaikki_path
    wiki_ps = wiki_paths if wiki_paths is not None else kaikki_paths
    dict_rec = dict_records if dict_records is not None else en_records
    dict_p = dict_path if dict_path is not None else en_path
    try:
        wiki_groups = _group_wiki_records(
            _iter_wiki_source(wiki_rec, wiki_p, paths=wiki_ps),
            "en",
            split_combined=True,
        )
        count, phrase_count, phrase_seen = _build_en_base_entries(
            conn, source, wiki_groups
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_entries_norm ON entries(normalized)"
        )
        conn.commit()
        if dict_rec is not None:
            dict_source: Iterable[dict[str, Any]] = dict_rec
        elif dict_p is not None:
            dict_source = _iter_kaikki_jsonl_progress(
                dict_p, on_progress, "解析 Kaikki 英语词典示例与短语"
            )
        else:
            dict_source = ()
        added, added_phrases = _stream_en_dict_enrichment(
            conn, dict_source,
            select_sql=_lookup_select(conn),
            phrase_seen=phrase_seen,
            on_progress=on_progress,
        )
        count += added
        phrase_count += added_phrases
        _finalize_db(
            conn, "en", count, _SOURCES["en"], phrase_count,
            warnings=warnings,
        )
        return count
    finally:
        conn.close()


_ASCII_ROMAN_RE = re.compile(r"^[A-Za-z0-9 .'(),;:!?+\-/]+$")


def _iter_kaikki_jsonl(path: Path) -> Iterator[dict[str, Any]]:
    path = Path(path)
    with path.open("rb") as probe:
        compressed = probe.read(2) == b"\x1f\x8b"
    opener = gzip.open if compressed else open
    kwargs: dict[str, Any] = {"encoding": "utf-8", "errors": "replace"}
    try:
        with opener(path, "rt", **kwargs) as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    record = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(record, dict):
                    yield record
    except (EOFError, gzip.BadGzipFile) as exc:
        raise RuntimeError(
            "Kaikki 词典数据文件不完整或已损坏，请重新下载"
        ) from exc


def _iter_kaikki_jsonl_progress(
    path: Path,
    on_progress: Callable[[int, int, str], None] | None = None,
    stage: str = "",
) -> Iterator[dict[str, Any]]:
    """Stream a JSONL (optionally gzipped) file with compressed-byte progress."""
    path = Path(path)
    try:
        total = path.stat().st_size
    except OSError:
        total = 0
    with path.open("rb") as raw:
        magic = raw.read(2)
        raw.seek(0)
        stream: Any = (
            gzip.GzipFile(fileobj=raw, mode="rb")
            if magic == b"\x1f\x8b" else raw
        )
        wrapper: io.TextIOWrapper | None = None
        try:
            wrapper = io.TextIOWrapper(
                stream, encoding="utf-8", errors="replace"
            )
            line_no = 0
            last_emit = time.monotonic()
            try:
                for line in wrapper:
                    line_no += 1
                    now = time.monotonic()
                    if (
                        on_progress
                        and line_no % 2000 == 0
                        and now - last_emit >= 1.5
                    ):
                        last_emit = now
                        on_progress(raw.tell(), total, stage)
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        record = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(record, dict):
                        yield record
            except (EOFError, gzip.BadGzipFile) as exc:
                raise RuntimeError(
                    "Kaikki 词典数据文件不完整或已损坏，请重新下载"
                ) from exc
            if on_progress and total > 0:
                on_progress(total, total, stage)
        finally:
            if wrapper is not None:
                try:
                    wrapper.detach()
                except Exception:
                    pass
            if stream is not raw:
                try:
                    stream.close()
                except Exception:
                    pass


def _format_pitch(value: Any) -> str:
    accents = _dedupe_strings(re.findall(r"-?\d+", str(value or "")))
    return "/".join(f"[{accent}]" for accent in accents)


def _accent_word_key(value: Any) -> str:
    return unicodedata.normalize("NFKC", _clean_text(value)).strip()


def _load_accents(
    text: str | None = None, path: Path | None = None
) -> dict[str, list[tuple[str, str]]]:
    raw = text
    if raw is None and path is not None:
        try:
            raw = Path(path).read_text(encoding="utf-8-sig", errors="replace")
        except OSError:
            raw = ""
    mapping: dict[str, list[tuple[str, str]]] = {}
    for line in str(raw or "").splitlines():
        parts = line.rstrip("\n").split("\t")
        if len(parts) < 3:
            continue
        headword = _accent_word_key(parts[0])
        reading = _normalize_key(parts[1], "ja")
        pitch = _format_pitch(parts[2])
        if not headword or not reading or not pitch:
            continue
        entries = mapping.setdefault(headword, [])
        pair = (reading, pitch)
        if pair not in entries:
            entries.append(pair)
    return mapping


def _pitch_for(
    headword: str,
    readings: Iterable[str],
    accents: dict[str, list[tuple[str, str]]],
) -> str:
    entries = accents.get(_accent_word_key(headword), [])
    if not entries:
        return ""
    reading_keys = {
        _normalize_key(reading, "ja") for reading in readings if reading
    }
    exact = [pitch for reading, pitch in entries if reading in reading_keys]
    selected = exact or [pitch for _, pitch in entries]
    return "/".join(dict.fromkeys(selected))


def _ja_sense_items(record: dict[str, Any]) -> list[str]:
    items: list[str] = []
    for sense in record.get("senses") or []:
        if not isinstance(sense, dict):
            continue
        glosses = sense.get("glosses") or sense.get("raw_glosses") or []
        joined = "；".join(_dedupe_strings(glosses))
        if joined:
            items.append(joined)
    return _dedupe_strings(items)


def _ja_readings(record: dict[str, Any]) -> list[str]:
    readings: list[str] = []
    seen: set[str] = set()

    def add(value: Any) -> None:
        text = unicodedata.normalize("NFKC", _clean_text(value))
        if not text or len(text) > 64 or not _is_kana(text):
            return
        if _CJK_RE.search(text):
            return
        compact = "".join(text.split())
        if not compact or any(
            not ("\u3040" <= ch <= "\u30ff") for ch in compact
        ):
            return
        key = _normalize_key(text, "ja")
        if key and key not in seen:
            seen.add(key)
            readings.append(text)

    for form in record.get("forms") or []:
        if not isinstance(form, dict):
            continue
        ruby = form.get("ruby") or []
        if isinstance(ruby, list):
            combined = "".join(
                str(part[1]) for part in ruby
                if isinstance(part, (list, tuple)) and len(part) > 1
            )
            add(combined)
        add(form.get("form"))
        if len(readings) >= 6:
            break
    for sound in record.get("sounds") or []:
        if isinstance(sound, dict):
            add(sound.get("other"))
        if len(readings) >= 6:
            break
    return readings[:6]


def _is_ja_record(record: dict[str, Any]) -> bool:
    code = record.get("lang_code")
    if code is not None and str(code).strip().lower() not in ("", "ja", "jpn"):
        return False
    return True


def _kaikki_pos(record: dict[str, Any]) -> str:
    return _clean_text(record.get("pos") or record.get("pos_title"))


def _ja_form_pairs(
    record: dict[str, Any], headword: str, readings: Iterable[str]
) -> list[tuple[str, str]]:
    pairs: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    normalized_headword = _normalize_key(headword, "ja")

    def add(value: Any) -> None:
        text = _clean_text(value)
        if not text or len(text) > 64 or _ASCII_ROMAN_RE.match(text):
            return
        normalized = _normalize_key(text, "ja")
        pair = (normalized, headword)
        if normalized and normalized != normalized_headword and pair not in seen:
            seen.add(pair)
            pairs.append(pair)

    for reading in readings:
        add(reading)
    for item in record.get("forms") or []:
        if not isinstance(item, dict):
            continue
        form = item.get("form")
        if form != headword:
            add(form)
        if len(pairs) >= 64:
            break
    return pairs[:64]


def _merge_display_readings(groups: Iterable[Iterable[str]]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for values in groups:
        for value in values:
            text = _clean_text(value)
            key = _normalize_key(text, "ja")
            if text and key and key not in seen:
                seen.add(key)
                out.append(text)
            if len(out) >= 6:
                return out
    return out


def _group_zh_wiki(
    records: Iterable[dict[str, Any]],
) -> tuple[dict[tuple[str, str], dict[str, Any]], dict[str, list[tuple[str, str]]]]:
    groups: dict[tuple[str, str], dict[str, Any]] = {}
    by_norm: dict[str, list[tuple[str, str]]] = {}
    for record in records:
        if not isinstance(record, dict) or not _is_ja_record(record):
            continue
        headword = _clean_text(record.get("word"))
        senses = _kaikki_senses(record)
        if not headword or not senses:
            continue
        pos = _kaikki_pos(record)
        normalized = _normalize_key(headword, "ja")
        key = (normalized, pos)
        group = groups.get(key)
        if group is None:
            group = {
                "headword": headword,
                "pos": pos,
                "readings": [],
                "senses": [],
                "forms": [],
                "is_phrase": _ja_phrase_word(headword, pos),
            }
            groups[key] = group
            by_norm.setdefault(normalized, []).append(key)
        readings = _ja_readings(record)
        group["readings"] = _merge_display_readings(
            (group["readings"], readings)
        )
        group["senses"] = _dedupe_senses((*group["senses"], *senses))
        for pair in _ja_form_pairs(record, headword, readings):
            if pair not in group["forms"]:
                group["forms"].append(pair)
    return groups, by_norm


def _stream_ja_dict_enrichment(
    conn: sqlite3.Connection,
    source: Iterable[dict[str, Any]],
    *,
    select_sql: str,
    accents: dict[str, list[tuple[str, str]]],
    phrase_seen: set[str],
    on_progress: Callable[[int, int, str], None] | None = None,
) -> tuple[int, int]:
    added_entries = 0
    added_phrases = 0
    processed = 0
    stage = "解析 Kaikki 日语词典示例与短语"
    if on_progress:
        on_progress(0, 1, stage)
    for record in source:
        processed += 1
        if processed % 20000 == 0:
            conn.commit()
        if not isinstance(record, dict) or not _is_ja_record(record):
            continue
        headword = _clean_text(record.get("word"))
        if not headword or len(headword) > 80:
            continue
        normalized = _normalize_key(headword, "ja")
        if not normalized:
            continue
        pos = _kaikki_pos(record)
        pos_key = pos.strip().lower()
        if pos_key in ("soft-redirect", "romanization", "character"):
            continue
        senses = _kaikki_senses(record)
        if not senses:
            continue
        has_examples = any(sense.get("examples") for sense in senses)
        has_japanese = bool(
            _KANA_RE.search(normalized) or _CJK_RE.search(normalized)
        )
        is_expression = (
            pos_key in _JA_PHRASE_POS and has_japanese
            and len(normalized) >= 3
        )
        is_phrase = bool(_ja_phrase_word(headword, pos) or is_expression)
        rows = list(conn.execute(
            f"{select_sql} WHERE normalized = ? ORDER BY id ASC LIMIT 4",
            (normalized,),
        ))
        if rows:
            if is_phrase:
                for row in rows:
                    if not int(row["is_phrase"] or 0):
                        conn.execute(
                            "UPDATE entries SET is_phrase = 1 WHERE id = ?",
                            (int(row["id"]),),
                        )
                added_phrases += _ensure_phrase_row(
                    conn, headword, normalized, "ja", phrase_seen
                )
            if has_examples:
                for row in rows:
                    _merge_row_sections(
                        conn, row, "英英释义", str(row["pos"] or pos), senses
                    )
            continue
        if not (is_phrase or (has_examples and has_japanese)):
            continue
        section = _make_rich_section("英英释义", pos, senses)
        if not section:
            continue
        readings = _ja_readings(record)
        conn.execute(_INSERT_ENTRY_SQL, (
            headword, normalized, " / ".join(readings),
            _pitch_for(headword, readings, accents), pos,
            "Kaikki English Wiktionary (Japanese)",
            _sections_json((section,)), 0, 1 if is_phrase else 0,
        ))
        added_entries += 1
        for pair in _ja_form_pairs(record, headword, readings):
            conn.execute(
                "INSERT INTO forms (form, lemma) VALUES (?, ?)", pair
            )
        if is_phrase:
            added_phrases += _ensure_phrase_row(
                conn, headword, normalized, "ja", phrase_seen
            )
    if on_progress:
        on_progress(1, 1, stage)
    return added_entries, added_phrases


def _build_ja_base_entries(
    conn: sqlite3.Connection,
    jp_source: Iterable[dict[str, Any]],
    zh_groups: dict[tuple[str, str], dict[str, Any]],
    zh_by_norm: dict[str, list[tuple[str, str]]],
    accents: dict[str, list[tuple[str, str]]],
) -> tuple[int, int, set[str]]:
    count = 0
    phrase_count = 0
    entry_batch: list[tuple[Any, ...]] = []
    form_batch: list[tuple[str, str]] = []
    phrase_batch: list[tuple[Any, ...]] = []
    phrase_seen: set[str] = set()
    seen_groups: set[tuple[str, str]] = set()
    merged_norms: set[str] = set()

    def flush() -> None:
        nonlocal phrase_count
        if entry_batch:
            conn.executemany(_INSERT_ENTRY_SQL, entry_batch)
            entry_batch.clear()
        if form_batch:
            conn.executemany(
                "INSERT INTO forms (form, lemma) VALUES (?, ?)", form_batch
            )
            form_batch.clear()
        if phrase_batch:
            conn.executemany(_INSERT_PHRASE_SQL, phrase_batch)
            phrase_count += len(phrase_batch)
            phrase_batch.clear()

    def queue_phrase(headword: str, normalized: str, is_phrase: int) -> None:
        if not is_phrase or normalized in phrase_seen:
            return
        phrase_seen.add(normalized)
        phrase_batch.append(_phrase_parts(headword, normalized, "ja"))

    def take_zh_groups(normalized: str, pos: str) -> list[dict[str, Any]]:
        key = (normalized, pos)
        if key in seen_groups:
            return []
        seen_groups.add(key)
        if key in zh_groups:
            return [zh_groups.pop(key)]
        if normalized in merged_norms:
            return []
        merged_norms.add(normalized)
        merged: list[dict[str, Any]] = []
        for zh_key in zh_by_norm.get(normalized, []):
            group = zh_groups.pop(zh_key, None)
            if group:
                merged.append(group)
        return merged

    for record in jp_source:
        if not isinstance(record, dict) or not _is_ja_record(record):
            continue
        headword = _clean_text(record.get("word"))
        if not headword or len(headword) > 80:
            continue
        normalized = _normalize_key(headword, "ja")
        pos = _kaikki_pos(record)
        jp_senses = _kaikki_senses(record)
        jp_readings = _ja_readings(record)
        merged = take_zh_groups(normalized, pos)
        sections: list[dict[str, Any] | None] = [
            _make_rich_section("日日释义", pos, jp_senses)
        ]
        sections.extend(
            _make_rich_section("中日释义", group["pos"], group["senses"])
            for group in merged
        )
        if not any(section and section.get("items") for section in sections):
            continue
        readings = _merge_display_readings(
            (jp_readings, *(group["readings"] for group in merged))
        )
        pairs = _ja_form_pairs(record, headword, jp_readings)
        for group in merged:
            for pair in group["forms"]:
                if pair not in pairs:
                    pairs.append(pair)
        is_phrase = 1 if _ja_phrase_word(headword, pos) else 0
        if not is_phrase and any(
            group.get("is_phrase") for group in merged
        ):
            is_phrase = 1
        entry_batch.append((
            headword, normalized, " / ".join(readings),
            _pitch_for(headword, readings, accents), pos,
            "jawiktionary + zhwiktionary" if merged else "jawiktionary",
            _sections_json(sections), 0, is_phrase,
        ))
        queue_phrase(headword, normalized, is_phrase)
        form_batch.extend(pairs)
        count += 1
        if (
            len(entry_batch) >= 2000 or len(form_batch) >= 4000
            or len(phrase_batch) >= 2000
        ):
            flush()

    for group in zh_groups.values():
        headword = group["headword"]
        normalized = _normalize_key(headword, "ja")
        readings = group["readings"]
        section = _make_rich_section(
            "中日释义", group["pos"], group["senses"]
        )
        if not section:
            continue
        is_phrase = 1 if (
            group.get("is_phrase") or _ja_phrase_word(headword, group["pos"])
        ) else 0
        entry_batch.append((
            headword, normalized, " / ".join(readings),
            _pitch_for(headword, readings, accents), group["pos"],
            "zhwiktionary", _sections_json((section,)), 0, is_phrase,
        ))
        queue_phrase(headword, normalized, is_phrase)
        form_batch.extend(group["forms"])
        count += 1
        if len(entry_batch) >= 2000 or len(form_batch) >= 4000:
            flush()
    flush()
    return count, phrase_count, phrase_seen


def build_ja_database(
    db_path: Path,
    *,
    jp_records: Iterable[dict[str, Any]] | None = None,
    zh_records: Iterable[dict[str, Any]] | None = None,
    accents_text: str | None = None,
    jp_path: Path | None = None,
    zh_paths: Iterable[Path] | None = None,
    accents_path: Path | None = None,
    dict_records: Iterable[dict[str, Any]] | None = None,
    dict_path: Path | None = None,
    kaikki_records: Iterable[dict[str, Any]] | None = None,
    kaikki_path: Path | None = None,
    en_records: Iterable[dict[str, Any]] | None = None,
    en_path: Path | None = None,
    warnings: list[str] | None = None,
    on_progress: Callable[[int, int, str], None] | None = None,
) -> int:
    """Build a rich JA dictionary from Kaikki JSONL and Kanjium accents."""
    accents = _load_accents(accents_text, accents_path)
    if zh_records is not None:
        zh_source: Iterable[dict[str, Any]] = zh_records
    elif zh_paths is not None:
        def iter_zh() -> Iterator[dict[str, Any]]:
            for path in zh_paths:
                yield from _iter_kaikki_jsonl(Path(path))
        zh_source = iter_zh()
    else:
        zh_source = ()
    zh_groups, zh_by_norm = _group_zh_wiki(zh_source)
    if jp_records is not None:
        jp_source: Iterable[dict[str, Any]] = jp_records
    elif jp_path is not None:
        jp_source = _iter_kaikki_jsonl(Path(jp_path))
    else:
        jp_source = ()
    conn = _open_build_db(db_path)
    try:
        count, phrase_count, phrase_seen = _build_ja_base_entries(
            conn, jp_source, zh_groups, zh_by_norm, accents
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_entries_norm ON entries(normalized)"
        )
        conn.commit()
        dict_rec = (
            dict_records if dict_records is not None
            else kaikki_records if kaikki_records is not None
            else en_records
        )
        dict_p = (
            dict_path if dict_path is not None
            else kaikki_path if kaikki_path is not None
            else en_path
        )
        if dict_rec is not None:
            dict_source: Iterable[dict[str, Any]] = dict_rec
        elif dict_p is not None:
            dict_source = _iter_kaikki_jsonl_progress(
                dict_p, on_progress, "解析 Kaikki 日语词典示例与短语"
            )
        else:
            dict_source = ()
        added, added_phrases = _stream_ja_dict_enrichment(
            conn, dict_source,
            select_sql=_lookup_select(conn),
            accents=accents,
            phrase_seen=phrase_seen,
            on_progress=on_progress,
        )
        count += added
        phrase_count += added_phrases
        _finalize_db(
            conn, "ja", count, _SOURCES["ja"], phrase_count,
            warnings=warnings,
        )
        return count
    finally:
        conn.close()


def _set_lang_state(
    lang: str,
    *,
    state: str | None = None,
    progress_pct: int | None = None,
    stage: str | None = None,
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
        if error is not None:
            info["error"] = error


def _download_language_sources(
    lang: str, proxy_url: str, mirror: str
) -> tuple[dict[str, Any], list[str]]:
    directory = _dicts_dir()
    directory.mkdir(parents=True, exist_ok=True)
    prefix = directory / f".tmp_{lang}_"
    warnings: list[str] = []
    weights = (
        {"word": 0.30, "ci": 0.30, "idiom": 0.12, "wiki": 0.28}
        if lang == "zh"
        else {"ecdict": 0.35, "zhwiki": 0.05, "dict": 0.60}
        if lang == "en"
        else {"jp": 0.28, "zh": 0.07, "dict": 0.57, "accents": 0.08}
    )
    total_weight = sum(weights.values())
    completed = 0.0

    def progress_cb(weight: float, stage: str) -> Callable[[int, int], None]:
        best_fraction = 0.0

        def callback(downloaded: int, total: int) -> None:
            nonlocal best_fraction
            if total > 0:
                best_fraction = max(
                    best_fraction, min(1.0, downloaded / total)
                )
            fraction = best_fraction
            pct = int(2 + 80 * (completed + weight * fraction) / total_weight)
            _set_lang_state(
                lang, state="downloading", progress_pct=pct, stage=stage
            )
        return callback

    def finish_source(weight: float, name: str) -> None:
        nonlocal completed
        completed += weight
        pct = int(2 + 80 * completed / total_weight)
        _set_lang_state(
            lang, state="downloading", progress_pct=pct, stage=f"已下载 {name}"
        )

    def required_source(
        weight: float,
        name: str,
        dst: Path,
        url: str,
        stage: str,
        expected_kind: str,
    ) -> Path:
        _download_source(
            url, name, dst, proxy_url, mirror,
            progress_cb(weight, stage),
            max_retries=5,
            expected_kind=expected_kind,
        )
        finish_source(weight, stage.removeprefix("下载 "))
        return dst

    def optional_source(
        weight: float,
        name: str,
        label: str,
        dst: Path,
        url: str,
        expected_kind: str,
    ) -> Path | None:
        nonlocal completed
        stage = f"下载 {label}"
        try:
            _download_source(
                url, name, dst, proxy_url, mirror,
                progress_cb(weight, stage),
                max_retries=5,
                expected_kind=expected_kind,
            )
        except Exception as exc:
            logger.warning(
                "词典 %s 跳过可选补充源 %s: %s", lang, label, exc
            )
            warnings.append(
                f"已跳过 {label}（{_short_error(exc, proxy_url)}）"
            )
            completed += weight
            pct = int(2 + 80 * completed / total_weight)
            _set_lang_state(
                lang, state="downloading", progress_pct=pct,
                stage=f"已跳过 {label}",
            )
            return None
        finish_source(weight, label)
        return dst

    if lang == "zh":
        required = (
            ("word", ".tmp_zh_word.json"),
            ("ci", ".tmp_zh_ci.json"),
            ("idiom", ".tmp_zh_idiom.json"),
        )
        paths: dict[str, Any] = {}
        for key, filename in required:
            dst = directory / filename
            paths[key] = required_source(
                weights[key],
                dst.name,
                dst,
                _ZH_URLS[key],
                f"下载 chinese-xinhua {key}",
                "json",
            )
        paths["wiki"] = optional_source(
            weights["wiki"],
            ".tmp_zh_kaikki.jsonl.gz",
            "Kaikki 汉语词典",
            directory / ".tmp_zh_kaikki.jsonl.gz",
            _ZH_WIKI_URL,
            "gzip",
        )
        return paths, warnings

    if lang == "en":
        last_error = ""
        result: dict[str, Any] = {}
        for name, url in _EN_URLS:
            dst = prefix.with_name(f".tmp_en_{name}")
            try:
                stage = f"下载 ECDICT {name}"
                _download_source(
                    url, name, dst, proxy_url, mirror,
                    progress_cb(weights["ecdict"], stage),
                    max_retries=5,
                    expected_kind="zip" if name.endswith(".zip") else "text",
                )
                if name.endswith(".zip"):
                    sqlite_path = prefix.with_name(".tmp_en_stardict.db")
                    _extract_sqlite_member(dst, sqlite_path)
                    result = {"sqlite": sqlite_path}
                    finish_source(weights["ecdict"], name)
                else:
                    result = {"csv": dst}
                    finish_source(weights["ecdict"], name)
                break
            except Exception as exc:
                last_error = _short_error(exc, proxy_url)
                _set_lang_state(
                    lang, state="downloading", progress_pct=2,
                    stage=f"{name} 不可用，尝试下一数据源",
                )
                continue
        if not result:
            raise RuntimeError(last_error or "ECDICT 数据源全部不可用")
        result["zhwiki"] = optional_source(
            weights["zhwiki"],
            ".tmp_en_zhwiktionary.jsonl.gz",
            "Kaikki 英语中文词典",
            prefix.with_name(".tmp_en_zhwiktionary.jsonl.gz"),
            _EN_ZH_WIKI_URL,
            "gzip",
        )
        result["dict"] = optional_source(
            weights["dict"],
            ".tmp_en_kaikki.jsonl.gz",
            "Kaikki 英语词典 (534 MB)",
            prefix.with_name(".tmp_en_kaikki.jsonl.gz"),
            _EN_DICT_URL,
            "gzip",
        )
        return result, warnings

    jp_dst = prefix.with_name(".tmp_ja_jawiktionary.jsonl.gz")
    paths = {
        "jp": required_source(
            weights["jp"],
            jp_dst.name,
            jp_dst,
            _JA_JP_URL,
            "下载 Kaikki 日语日日词典",
            "gzip",
        )
    }
    paths["zh"] = optional_source(
        weights["zh"],
        ".tmp_ja_zhwiktionary.jsonl.gz",
        "Kaikki 中日词典",
        prefix.with_name(".tmp_ja_zhwiktionary.jsonl.gz"),
        _JA_ZH_URL,
        "gzip",
    )
    paths["dict"] = optional_source(
        weights["dict"],
        ".tmp_ja_enwiktionary.jsonl.gz",
        "Kaikki 日语英语词典",
        prefix.with_name(".tmp_ja_enwiktionary.jsonl.gz"),
        _JA_EN_DICT_URL,
        "gzip",
    )
    paths["accents"] = optional_source(
        weights["accents"],
        ".tmp_ja_kanjium.txt",
        "Kanjium 声调词典",
        prefix.with_name(".tmp_ja_kanjium.txt"),
        _JA_ACCENTS_URL,
        "text",
    )
    return paths, warnings


def _dict_worker(lang: str) -> None:
    directory = _dicts_dir()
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
        _set_lang_state(
            lang, state="downloading", progress_pct=2,
            stage="准备下载字词典数据源", error="",
        )
        sources, warnings = _download_language_sources(
            lang, proxy_url, mirror
        )
        _set_lang_state(
            lang, state="building", progress_pct=85,
            stage="构建 SQLite 离线词典",
        )

        def build_progress(done: int, total: int, stage: str) -> None:
            fraction = min(1.0, done / total) if total > 0 else 0.0
            pct = int(86 + 13 * fraction)
            _set_lang_state(
                lang, state="building", progress_pct=pct, stage=stage
            )

        tmp_db.unlink(missing_ok=True)
        if lang == "zh":
            count = build_zh_database(
                tmp_db,
                word_path=sources["word"],
                ci_path=sources["ci"],
                idiom_path=sources["idiom"],
                wiki_path=sources.get("wiki"),
                warnings=warnings,
                on_progress=build_progress,
            )
        elif lang == "en":
            common = {
                "wiki_path": sources.get("zhwiki"),
                "dict_path": sources.get("dict"),
                "warnings": warnings,
                "on_progress": build_progress,
            }
            if sources.get("sqlite") is not None:
                count = build_en_database(
                    tmp_db,
                    sqlite_path=sources["sqlite"],
                    **common,
                )
            else:
                count = build_en_database(
                    tmp_db,
                    csv_path=sources["csv"],
                    **common,
                )
        else:
            zh_path = sources.get("zh")
            count = build_ja_database(
                tmp_db,
                jp_path=sources["jp"],
                zh_paths=(zh_path,) if zh_path is not None else (),
                accents_path=sources.get("accents"),
                dict_path=sources.get("dict"),
                warnings=warnings,
                on_progress=build_progress,
            )
        if count <= 0:
            raise RuntimeError("词典构建结果为空")
        for suffix in ("-wal", "-shm"):
            Path(f"{final_path}{suffix}").unlink(missing_ok=True)
        os.replace(tmp_db, final_path)
        for suffix in ("-wal", "-shm"):
            Path(f"{final_path}{suffix}").unlink(missing_ok=True)
        with _stats_lock:
            _stats_cache.pop(str(final_path), None)
        _set_lang_state(
            lang, state="ready", progress_pct=100, stage="ready", error=""
        )
    except Exception as exc:
        logger.exception("构建 %s 词典失败", lang)
        message = _short_error(exc, proxy_url)
        _set_lang_state(
            lang, state="error", progress_pct=0, stage="error",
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
    try:
        stat = path.stat()
    except OSError:
        return {
            "entry_count": 0,
            "size_bytes": 0,
            "updated_at": 0,
            "warnings": [],
        }
    identity = (stat.st_mtime_ns, stat.st_size)
    key = str(path)
    with _stats_lock:
        cached = _stats_cache.get(key)
        if cached and cached[0] == identity:
            return dict(cached[1])
    entry_count = 0
    updated_at = int(stat.st_mtime)
    warnings: list[str] = []
    try:
        uri = path.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=2)) as conn:
            meta: dict[str, str] = {}
            for k, v in conn.execute("SELECT key, value FROM meta"):
                meta[str(k)] = str(v)
            try:
                entry_count = int(meta.get("entry_count") or 0)
            except ValueError:
                entry_count = 0
            if not entry_count:
                row = conn.execute("SELECT COUNT(*) FROM entries").fetchone()
                entry_count = int(row[0]) if row else 0
            try:
                updated_at = int(meta.get("updated_at") or updated_at)
            except ValueError:
                pass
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
            logger.exception("构建 %s 词典失败", lang)
            _set_lang_state(
                lang, state="error", progress_pct=0, stage="error",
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
            "warnings": [],
        }
        with _queue_lock:
            active = _is_lang_active_or_queued(lang)
            with _lang_locks[lang]:
                info = dict(_lang_state[lang])
                if active and info["state"] == "idle":
                    info.update(
                        state="downloading", progress_pct=0,
                        stage="排队等待下载...", error="",
                    )
                if not active and info["state"] in _ACTIVE_STATES:
                    info["state"] = "error" if info.get("error") else "idle"
                if installed and info["state"] == "idle":
                    info.update(state="ready", progress_pct=100, stage="ready")
                if not installed and info["state"] == "ready":
                    info.update(state="idle", progress_pct=0, stage="")
                if info["state"] == "ready":
                    info.update(progress_pct=100, stage="ready")
        result[lang] = {
            "lang": lang,
            "label": _LABELS[lang],
            "state": info["state"],
            "installed": installed,
            "progress_pct": max(0, min(100, int(info.get("progress_pct") or 0))),
            "stage": str(info.get("stage") or ""),
            "entry_count": int(stats["entry_count"]),
            "size_bytes": int(stats["size_bytes"]),
            "updated_at": int(stats["updated_at"]),
            "error": str(info.get("error") or ""),
            "sources": _SOURCES[lang],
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
                "state": "idle", "progress_pct": 0, "stage": "", "error": ""
            }
    with _stats_lock:
        _stats_cache.pop(str(path), None)
    return get_status()


_LOOKUP_SELECT = (
    "SELECT id, headword, normalized, reading, pitch, pos, source_name, "
    "sections_json, freq, is_phrase FROM entries"
)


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


def _decode_sections(raw: Any, fallback_pos: str) -> list[dict[str, Any]]:
    try:
        decoded = json.loads(str(raw or "[]"))
    except (TypeError, ValueError):
        decoded = []
    sections: list[dict[str, Any]] = []
    if not isinstance(decoded, list):
        return sections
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
                items.append({"gloss": gloss, "examples": examples})
            elif isinstance(item, str):
                text = item.strip()
                if text:
                    items.append(text)
            elif item is not None:
                text = str(item).strip()
                if text:
                    items.append(text)
        if not items:
            continue
        sections.append({
            "label": str(section.get("label") or ""),
            "pos": str(section.get("pos") or fallback_pos or ""),
            "items": items,
        })
    return sections


def _entry_from_row(row: sqlite3.Row) -> dict[str, Any]:
    pos = str(row["pos"] or "")
    is_phrase = bool(row["is_phrase"]) if "is_phrase" in row.keys() else False
    return {
        "headword": str(row["headword"] or ""),
        "reading": str(row["reading"] or ""),
        "pitch": str(row["pitch"] or ""),
        "pos": pos,
        "source_name": str(row["source_name"] or ""),
        "is_phrase": is_phrase,
        "sections": _decode_sections(row["sections_json"], pos),
    }


def _entries_from_matches(
    matches: Iterable[dict[str, Any]], limit: int = _MAX_ENTRIES
) -> list[dict[str, Any]]:
    return [
        _entry_from_row(item["row"])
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
    entries = _entries_from_matches(matches, _MAX_ENTRIES)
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


def _lookup_direct_phrase(
    conn: sqlite3.Connection,
    query: str,
    lang_key: str,
    candidate_values: Iterable[str],
    *,
    select_sql: str,
    has_phrases: bool,
    has_forms: bool,
) -> tuple[str, list[dict[str, Any]]] | None:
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
                    return headword, matches
    rows = _fetch_lookup_rows(
        conn,
        (query,),
        variants,
        select_sql=select_sql,
    )
    phrase_entries: list[sqlite3.Row] = []
    for row in rows:
        headword = str(row["headword"] or "")
        is_phrase = bool(row["is_phrase"]) if "is_phrase" in row.keys() else False
        if is_phrase or (
            lang_key == "en" and " " in headword.strip()
        ):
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
    best_headword = str(ordered[0]["row"]["headword"] or "").strip()
    return best_headword, ordered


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
                headword, ordered = direct
                return _build_lookup_result(
                    query=query,
                    lang=lang_key,
                    installed=True,
                    matched_word=headword,
                    matched_phrase=headword,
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
