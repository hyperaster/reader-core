"""Managed offline SQLite dictionary engine for ZH, EN, and JA lookups."""
from __future__ import annotations

import csv
import gzip
import json
import os
import re
import shutil
import sqlite3
import subprocess
import threading
import time
import unicodedata
import urllib.error
import urllib.request
import zipfile
from contextlib import closing
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Iterable, Iterator

from .. import config, db
from ..suwayomi import normalize_http_url

_UA = "ReaderHub-Dict/1.0"
_LANGS = ("zh", "en", "ja")
_LABELS = {"zh": "中文词典", "en": "英语双解词典", "ja": "日语词典"}
_SOURCES = {
    "zh": "chinese-xinhua (word.json, ci.json, idiom.json)",
    "en": "ECDICT (ecdict-sqlite-28.zip; fallback ecdict.csv / ecdict.mini.csv)",
    "ja": "jawiktionary + zhwiktionary + Kanjium pitch accents",
}
_ZH_URLS = {
    "word": "https://github.com/pwxcoo/chinese-xinhua/raw/master/data/word.json",
    "ci": "https://github.com/pwxcoo/chinese-xinhua/raw/master/data/ci.json",
    "idiom": "https://github.com/pwxcoo/chinese-xinhua/raw/master/data/idiom.json",
}
_EN_URLS = (
    ("ecdict-sqlite-28.zip",
     "https://github.com/skywind3000/ECDICT/releases/download/1.0.28/ecdict-sqlite-28.zip"),
    ("ecdict.csv",
     "https://github.com/skywind3000/ECDICT/raw/master/ecdict.csv"),
    ("ecdict.mini.csv",
     "https://github.com/skywind3000/ECDICT/raw/master/ecdict.mini.csv"),
)
_JA_JP_URL = (
    "https://kaikki.org/jawiktionary/%E6%97%A5%E6%9C%AC%E8%AA%9E/"
    "kaikki.org-dictionary-%E6%97%A5%E6%9C%AC%E8%AA%9E.jsonl.gz"
)
_JA_ZH_URL = (
    "https://kaikki.org/zhwiktionary/%E6%97%A5%E8%AF%AD/"
    "kaikki.org-dictionary-%E6%97%A5%E8%AF%AD.jsonl.gz"
)
_JA_ACCENTS_URL = (
    "https://github.com/mifunetoshiro/kanjium/raw/master/"
    "data/source_files/raw/accents.txt"
)
_CHUNK = 64 * 1024
_MAX_ENTRIES = 6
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
  freq INTEGER DEFAULT 0
);
CREATE TABLE forms (
  form TEXT NOT NULL,
  lemma TEXT NOT NULL
);
"""
_INDEXES_SQL = """
CREATE INDEX idx_entries_headword ON entries(headword);
CREATE INDEX idx_entries_norm ON entries(normalized);
CREATE INDEX idx_entries_reading ON entries(reading);
CREATE INDEX idx_forms_form ON forms(form);
"""

_lang_locks = {lang: threading.RLock() for lang in _LANGS}
_lang_state: dict[str, dict[str, Any]] = {
    lang: {"state": "idle", "progress_pct": 0, "stage": "", "error": ""}
    for lang in _LANGS
}
_download_threads: dict[str, threading.Thread | None] = {lang: None for lang in _LANGS}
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


def _apply_mirror(url: str, mirror: str) -> str:
    base = (mirror or "").strip().rstrip("/")
    if not base or not url.startswith("https://github.com/"):
        return url
    prefix = base + "/"
    return url if url.startswith(prefix) else prefix + url


def _open(req: urllib.request.Request, proxy: str, timeout: int):
    if proxy:
        return urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": proxy, "https": proxy})
        ).open(req, timeout=timeout)
    return urllib.request.urlopen(req, timeout=timeout)


def _stream_download(
    url: str,
    dst: Path,
    proxy_url: str,
    on_progress: Callable[[int, int], None] | None = None,
    timeout: int = 600,
) -> None:
    url = normalize_http_url(
        url, label="字典下载地址", allow_query=False, allow_private=False
    )
    dst.parent.mkdir(parents=True, exist_ok=True)
    proxy = (proxy_url or "").strip()
    if proxy.lower().startswith("socks"):
        try:
            subprocess.run(
                ["curl", "-fsSL", "--proxy", proxy, "-o", str(dst), url],
                check=True,
                timeout=timeout,
            )
        except subprocess.CalledProcessError as exc:
            raise RuntimeError(f"curl 下载失败 (exit {exc.returncode})") from exc
        size = dst.stat().st_size
        if on_progress:
            on_progress(size, size)
        return
    req = urllib.request.Request(url, headers={"User-Agent": _UA})
    with _open(req, proxy, timeout) as resp, dst.open("wb") as out:
        length = resp.headers.get("Content-Length") or "0"
        total = int(length) if str(length).isdigit() else 0
        downloaded = 0
        while chunk := resp.read(_CHUNK):
            out.write(chunk)
            downloaded += len(chunk)
            if on_progress:
                on_progress(downloaded, total)


def _download_source(
    url: str,
    name: str,
    dst: Path,
    proxy_url: str,
    mirror: str,
    on_progress: Callable[[int, int], None] | None = None,
) -> None:
    source_url = normalize_http_url(
        url, label="字典数据源地址", allow_query=False, allow_private=False
    )
    mirrored = _apply_mirror(source_url, mirror)
    dst.unlink(missing_ok=True)
    try:
        _stream_download(mirrored, dst, proxy_url, on_progress)
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"下载 {name} 失败: HTTP {exc.code}") from exc
    except Exception as exc:
        message = str(exc)
        proxy = (proxy_url or "").strip()
        if proxy:
            message = message.replace(proxy, "<proxy>")
        raise RuntimeError(f"下载 {name} 失败: {message}") from exc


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


def _sections_json(sections: Iterable[dict[str, Any] | None]) -> str:
    cleaned = [sec for sec in sections if sec and sec.get("items")]
    return json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))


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
    "source_name, sections_json, freq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
)


def _finalize_db(
    conn: sqlite3.Connection, lang: str, entry_count: int, sources: str
) -> None:
    conn.commit()
    _create_indexes(conn)
    now = str(int(time.time()))
    meta = (
        ("schema_version", "1"),
        ("lang", lang),
        ("entry_count", str(entry_count)),
        ("updated_at", now),
        ("sources", sources),
    )
    conn.executemany(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", meta
    )
    conn.commit()


def _open_build_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    db_path.unlink(missing_ok=True)
    conn = sqlite3.connect(db_path, timeout=10)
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


def build_zh_database(
    db_path: Path,
    *,
    word_rows: Iterable[dict[str, Any]] | None = None,
    ci_rows: Iterable[dict[str, Any]] | None = None,
    idiom_rows: Iterable[dict[str, Any]] | None = None,
    word_path: Path | None = None,
    ci_path: Path | None = None,
    idiom_path: Path | None = None,
) -> int:
    """Build a Chinese dictionary from chinese-xinhua JSON rows or files."""
    conn = _open_build_db(db_path)
    count = 0
    try:
        sources = (
            ("word", word_rows if word_rows is not None else (
                _iter_json_array(word_path) if word_path is not None else ()
            )),
            ("ci", ci_rows if ci_rows is not None else (
                _iter_json_array(ci_path) if ci_path is not None else ()
            )),
            ("idiom", idiom_rows if idiom_rows is not None else (
                _iter_json_array(idiom_path) if idiom_path is not None else ()
            )),
        )

        def rows() -> Iterator[tuple[Any, ...]]:
            nonlocal count
            for kind, iterable in sources:
                for record in iterable:
                    if not isinstance(record, dict):
                        continue
                    headword = _clean_text(
                        record.get("word") if kind != "ci" else record.get("ci")
                    )
                    items = _split_items(record.get("explanation"))
                    if not headword or not items:
                        continue
                    reading = _clean_text(record.get("pinyin"))
                    section = _make_section("中文释义", "", items)
                    count += 1
                    yield (
                        headword,
                        _normalize_key(headword, "zh"),
                        reading,
                        "",
                        "",
                        "chinese-xinhua",
                        _sections_json((section,)),
                        0,
                    )

        _insert_batches(conn, _INSERT_ENTRY_SQL, rows())
        _finalize_db(conn, "zh", count, _SOURCES["zh"])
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


def build_en_database(
    db_path: Path,
    *,
    rows: Iterable[dict[str, Any]] | None = None,
    sqlite_path: Path | None = None,
    csv_path: Path | None = None,
) -> int:
    """Build an English/Chinese/English dictionary from ECDICT rows or files."""
    conn = _open_build_db(db_path)
    count = 0
    entry_batch: list[tuple[Any, ...]] = []
    form_batch: list[tuple[str, str]] = []

    def flush() -> None:
        if entry_batch:
            conn.executemany(_INSERT_ENTRY_SQL, entry_batch)
            entry_batch.clear()
        if form_batch:
            conn.executemany(
                "INSERT INTO forms (form, lemma) VALUES (?, ?)", form_batch
            )
            form_batch.clear()

    source: Iterable[dict[str, Any]]
    if rows is not None:
        source = rows
    elif sqlite_path is not None:
        source = _iter_ecdict_sqlite(sqlite_path)
    elif csv_path is not None:
        source = _iter_ecdict_csv(csv_path)
    else:
        source = ()
    try:
        for record in source:
            if not isinstance(record, dict):
                continue
            headword = _clean_text(record.get("word"))
            if not headword:
                continue
            normalized = _normalize_key(headword, "en")
            reading = _clean_text(record.get("phonetic"))
            pos = _clean_text(record.get("pos"))
            sections = [
                _make_section(
                    "英中释义", pos, _split_items(record.get("translation"))
                ),
                _make_section(
                    "英英释义", pos, _split_items(record.get("definition"))
                ),
            ]
            entry_batch.append((
                headword, normalized, reading, "", pos, "ECDICT",
                _sections_json(sections),
                _ecdict_freq(record.get("bnc"), record.get("frq")),
            ))
            count += 1
            for form, lemma in _parse_ecdict_exchange(
                headword, record.get("exchange")
            ):
                norm_form = _normalize_key(form, "en")
                if norm_form and norm_form != _normalize_key(lemma, "en"):
                    form_batch.append((norm_form, lemma))
            if len(entry_batch) >= 2000 or len(form_batch) >= 4000:
                flush()
        flush()
        _finalize_db(conn, "en", count, _SOURCES["en"])
        return count
    finally:
        conn.close()


_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
_ASCII_ROMAN_RE = re.compile(r"^[A-Za-z0-9 .'(),;:!?+\-/]+$")


def _iter_kaikki_jsonl(path: Path) -> Iterator[dict[str, Any]]:
    path = Path(path)
    with path.open("rb") as probe:
        compressed = probe.read(2) == b"\x1f\x8b"
    opener = gzip.open if compressed else open
    kwargs: dict[str, Any] = {"encoding": "utf-8", "errors": "replace"}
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
        items = _ja_sense_items(record)
        if not headword or not items:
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
                "items": [],
                "forms": [],
            }
            groups[key] = group
            by_norm.setdefault(normalized, []).append(key)
        readings = _ja_readings(record)
        group["readings"] = _merge_display_readings(
            (group["readings"], readings)
        )
        group["items"] = _dedupe_strings((*group["items"], *items))
        for pair in _ja_form_pairs(record, headword, readings):
            if pair not in group["forms"]:
                group["forms"].append(pair)
    return groups, by_norm


def build_ja_database(
    db_path: Path,
    *,
    jp_records: Iterable[dict[str, Any]] | None = None,
    zh_records: Iterable[dict[str, Any]] | None = None,
    accents_text: str | None = None,
    jp_path: Path | None = None,
    zh_paths: Iterable[Path] | None = None,
    accents_path: Path | None = None,
) -> int:
    """Build a Japanese dictionary from Kaikki JSONL and Kanjium accents."""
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
    count = 0
    entry_batch: list[tuple[Any, ...]] = []
    form_batch: list[tuple[str, str]] = []
    seen_groups: set[tuple[str, str]] = set()
    merged_norms: set[str] = set()

    def flush() -> None:
        if entry_batch:
            conn.executemany(_INSERT_ENTRY_SQL, entry_batch)
            entry_batch.clear()
        if form_batch:
            conn.executemany(
                "INSERT INTO forms (form, lemma) VALUES (?, ?)", form_batch
            )
            form_batch.clear()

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

    try:
        for record in jp_source:
            if not isinstance(record, dict) or not _is_ja_record(record):
                continue
            headword = _clean_text(record.get("word"))
            if not headword:
                continue
            normalized = _normalize_key(headword, "ja")
            pos = _kaikki_pos(record)
            jp_items = _ja_sense_items(record)
            jp_readings = _ja_readings(record)
            merged = take_zh_groups(normalized, pos)
            sections: list[dict[str, Any] | None] = [
                _make_section("日日释义", pos, jp_items)
            ]
            sections.extend(
                _make_section("中日释义", group["pos"], group["items"])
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
            source_name = (
                "jawiktionary + zhwiktionary" if merged else "jawiktionary"
            )
            entry_batch.append((
                headword,
                normalized,
                " / ".join(readings),
                _pitch_for(headword, readings, accents),
                pos,
                source_name,
                _sections_json(sections),
                0,
            ))
            form_batch.extend(pairs)
            count += 1
            if len(entry_batch) >= 2000 or len(form_batch) >= 4000:
                flush()
        for group in zh_groups.values():
            headword = group["headword"]
            readings = group["readings"]
            entry_batch.append((
                headword,
                _normalize_key(headword, "ja"),
                " / ".join(readings),
                _pitch_for(headword, readings, accents),
                group["pos"],
                "zhwiktionary",
                _sections_json((
                    _make_section("中日释义", group["pos"], group["items"]),
                )),
                0,
            ))
            form_batch.extend(group["forms"])
            count += 1
            if len(entry_batch) >= 2000 or len(form_batch) >= 4000:
                flush()
        flush()
        _finalize_db(conn, "ja", count, _SOURCES["ja"])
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
) -> dict[str, Any]:
    directory = _dicts_dir()
    directory.mkdir(parents=True, exist_ok=True)
    prefix = directory / f".tmp_{lang}_"
    weights = (
        {"word": 0.42, "ci": 0.42, "idiom": 0.16}
        if lang == "zh"
        else {"ecdict": 1.0}
        if lang == "en"
        else {"jp": 0.72, "zh": 0.20, "accents": 0.08}
    )
    total_weight = sum(weights.values())
    completed = 0.0

    def progress_cb(weight: float, stage: str) -> Callable[[int, int], None]:
        def callback(downloaded: int, total: int) -> None:
            fraction = min(1.0, downloaded / total) if total > 0 else 0.0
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

    if lang == "zh":
        specs = (
            ("word", _ZH_URLS["word"], prefix.with_name(f".tmp_zh_word.json")),
            ("ci", _ZH_URLS["ci"], prefix.with_name(f".tmp_zh_ci.json")),
            ("idiom", _ZH_URLS["idiom"], prefix.with_name(f".tmp_zh_idiom.json")),
        )
        paths: dict[str, Path] = {}
        for key, url, dst in specs:
            stage = f"下载 chinese-xinhua {dst.name.rsplit('_', 1)[-1]}"
            _download_source(
                url, dst.name, dst, proxy_url, mirror,
                progress_cb(weights[key], stage),
            )
            finish_source(weights[key], dst.name.rsplit("_", 1)[-1])
            paths[key] = dst
        return paths

    if lang == "en":
        last_error = ""
        for name, url in _EN_URLS:
            dst = prefix.with_name(f".tmp_en_{name}")
            try:
                stage = f"下载 ECDICT {name}"
                _download_source(
                    url, name, dst, proxy_url, mirror,
                    progress_cb(weights["ecdict"], stage),
                )
                if name.endswith(".zip"):
                    sqlite_path = prefix.with_name(".tmp_en_stardict.db")
                    _extract_sqlite_member(dst, sqlite_path)
                    finish_source(weights["ecdict"], name)
                    return {"sqlite": sqlite_path}
                finish_source(weights["ecdict"], name)
                return {"csv": dst}
            except Exception as exc:
                last_error = str(exc)
                completed = 0.0
                _set_lang_state(
                    lang, state="downloading", progress_pct=2,
                    stage=f"{name} 不可用，尝试下一数据源",
                )
                continue
        raise RuntimeError(last_error or "ECDICT 数据源全部不可用")

    specs = (
        ("jp", _JA_JP_URL, prefix.with_name(".tmp_ja_jawiktionary.jsonl.gz"),
         "下载 Kaikki 日语日日词典"),
        ("zh", _JA_ZH_URL, prefix.with_name(".tmp_ja_zhwiktionary.jsonl.gz"),
         "下载 Kaikki 中日词典"),
        ("accents", _JA_ACCENTS_URL, prefix.with_name(".tmp_ja_kanjium.txt"),
         "下载 Kanjium 声调词典"),
    )
    paths = {}
    for key, url, dst, stage in specs:
        _download_source(
            url, dst.name, dst, proxy_url, mirror,
            progress_cb(weights[key], stage),
        )
        finish_source(weights[key], dst.name.rsplit("_", 1)[-1])
        paths[key] = dst
    return paths


def _dict_worker(lang: str) -> None:
    directory = _dicts_dir()
    tmp_db = directory / f".tmp_{lang}.db"
    final_path = _dict_path(lang)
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
        sources = _download_language_sources(lang, proxy_url, mirror)
        _set_lang_state(
            lang, state="building", progress_pct=85,
            stage="构建 SQLite 离线词典",
        )
        tmp_db.unlink(missing_ok=True)
        if lang == "zh":
            count = build_zh_database(
                tmp_db,
                word_path=sources["word"],
                ci_path=sources["ci"],
                idiom_path=sources["idiom"],
            )
        elif lang == "en":
            if sources.get("sqlite") is not None:
                count = build_en_database(tmp_db, sqlite_path=sources["sqlite"])
            else:
                count = build_en_database(tmp_db, csv_path=sources["csv"])
        else:
            count = build_ja_database(
                tmp_db,
                jp_path=sources["jp"],
                zh_paths=(sources["zh"],),
                accents_path=sources["accents"],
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
        message = str(exc).strip() or type(exc).__name__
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
        return {"entry_count": 0, "size_bytes": 0, "updated_at": 0}
    identity = (stat.st_mtime_ns, stat.st_size)
    key = str(path)
    with _stats_lock:
        cached = _stats_cache.get(key)
        if cached and cached[0] == identity:
            return dict(cached[1])
    entry_count = 0
    updated_at = int(stat.st_mtime)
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
    except sqlite3.Error:
        pass
    result = {
        "entry_count": entry_count,
        "size_bytes": stat.st_size,
        "updated_at": updated_at,
    }
    with _stats_lock:
        _stats_cache[key] = (identity, dict(result))
    return result


def get_status() -> dict[str, dict[str, Any]]:
    """Return installation and active download/build status for all languages."""
    result: dict[str, dict[str, Any]] = {}
    for lang in _LANGS:
        path = _dict_path(lang)
        installed = path.is_file()
        stats = _read_db_stats(lang) if installed else {
            "entry_count": 0, "size_bytes": 0, "updated_at": 0,
        }
        with _lang_locks[lang]:
            info = dict(_lang_state[lang])
            thread = _download_threads.get(lang)
            active = bool(thread and thread.is_alive())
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
        }
    return result


def trigger_download(lang: str) -> dict[str, dict[str, Any]]:
    """Start background dictionary downloads idempotently and return status."""
    value = _check_lang(lang, allow_all=True)
    targets = _LANGS if value == "all" else (value,)
    for item in targets:
        with _lang_locks[item]:
            thread = _download_threads.get(item)
            if (
                (thread is not None and thread.is_alive())
                or _lang_state[item]["state"] in _ACTIVE_STATES
            ):
                continue
            _lang_state[item].update(
                state="downloading", progress_pct=0, stage="queued", error=""
            )
            thread = threading.Thread(
                target=_dict_worker,
                args=(item,),
                daemon=True,
                name=f"reader-dict-{item}",
            )
            _download_threads[item] = thread
            try:
                thread.start()
            except Exception as exc:
                _download_threads[item] = None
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
    with _lang_locks[value]:
        thread = _download_threads.get(value)
        if (
            (thread is not None and thread.is_alive())
            or _lang_state[value]["state"] in _ACTIVE_STATES
        ):
            raise ValueError("词典正在下载或构建，无法删除")
        for suffix in ("", "-wal", "-shm"):
            Path(f"{path}{suffix}").unlink(missing_ok=True)
        for tmp in directory.glob(f".tmp_{value}*"):
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
        _download_threads[value] = None
        _lang_state[value] = {
            "state": "idle", "progress_pct": 0, "stage": "", "error": ""
        }
    with _stats_lock:
        _stats_cache.pop(str(path), None)
    return get_status()


_LOOKUP_SELECT = (
    "SELECT id, headword, normalized, reading, pitch, pos, source_name, "
    "sections_json, freq FROM entries"
)


def _fetch_lookup_rows(
    conn: sqlite3.Connection,
    headwords: Iterable[str] = (),
    normalized: Iterable[str] = (),
    readings: Iterable[str] = (),
) -> list[sqlite3.Row]:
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
        f"{_LOOKUP_SELECT} WHERE {' OR '.join(clauses)} "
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
        items = [
            str(item) for item in (section.get("items") or [])
            if str(item).strip()
        ]
        sections.append({
            "label": str(section.get("label") or ""),
            "pos": str(section.get("pos") or fallback_pos or ""),
            "items": items,
        })
    return sections


def _build_lookup_result(
    *,
    query: str,
    lang: str,
    installed: bool,
    matched_word: str = "",
    lemma: str = "",
    matches: Iterable[dict[str, Any]] = (),
) -> dict[str, Any]:
    entries: list[dict[str, Any]] = []
    for item in list(matches)[:_MAX_ENTRIES]:
        row = item["row"]
        pos = str(row["pos"] or "")
        entries.append({
            "headword": str(row["headword"] or ""),
            "reading": str(row["reading"] or ""),
            "pitch": str(row["pitch"] or ""),
            "pos": pos,
            "source_name": str(row["source_name"] or ""),
            "sections": _decode_sections(row["sections_json"], pos),
        })
    return {
        "ok": True,
        "query": query,
        "lang": lang,
        "installed": installed,
        "matched_word": matched_word,
        "lemma": lemma,
        "entries": entries,
    }


def lookup(
    word: str,
    lang: str = "auto",
    candidates: list[str] | None = None,
) -> dict[str, Any]:
    """Look up a word using indexed exact, reading, form, and prefix probes."""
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
            if form_priorities:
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
                        f"{_LOOKUP_SELECT} WHERE normalized IN ({placeholders}) "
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
