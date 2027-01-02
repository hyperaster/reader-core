"""Shared Schema v4 dictionary-builder utilities.

This module intentionally depends only on the Python standard library so the
CI dictionary builders can run without importing the application package.
"""
from __future__ import annotations

import bz2
import gzip
import hashlib
import json
import os
import re
import shutil
import sqlite3
import ssl
import subprocess
import time
import unicodedata
from http.client import IncompleteRead
from pathlib import Path
from typing import Any, Iterable, Iterator
from urllib import error as urlerror
from urllib import request as urlrequest

__all__ = [
    "SCHEMA_VERSION", "UA", "LANGS", "MAX_EXAMPLES", "MAX_EXAMPLE_CHARS",
    "MAX_PHRASE_WORDS", "CANONICAL_POS", "SECTION_ORDER",
    "DIRECTIONS_BY_LANG", "FEATURES_BY_LANG",
    "INSERT_ENTRY_SQL", "INSERT_PHRASE_SQL", "INSERT_FORM_SQL",
    "strip_trailing_punct", "normalize_key", "clean_text", "dedupe_strings",
    "normalize_pos", "parse_ecdict_pos", "extract_domain_tag",
    "strip_leading_numbering", "clean_examples", "dedupe_senses",
    "make_rich_section", "merge_senses_into_sections", "order_sections",
    "sections_json", "phrase_parts", "en_phrase_word_count", "open_build_db",
    "create_indexes", "finalize_db", "iter_json_array", "iter_kaikki_jsonl",
    "kaikki_senses", "kaikki_ipa", "normalize_ipa", "kaikki_ipa_pair",
    "build_readings_json", "select_primary_reading", "download_url",
    "load_tatoeba_sentences", "load_tatoeba_bilingual",
    "compress_and_hash_db",
]

SCHEMA_VERSION = "4"
UA = "ReaderHub-DictBuilder/4.0"
LANGS = ("zh", "ja", "en")
MAX_EXAMPLES = 3
MAX_EXAMPLE_CHARS = 220
MAX_PHRASE_WORDS = 7

CANONICAL_POS: frozenset[str] = frozenset({
    "NOUN", "VERB", "ADJ", "ADV", "PRON", "PREP", "CONJ", "INTJ", "NUM",
    "PART", "AUX", "DET", "PREFIX", "SUFFIX", "COUNTER", "PHRASE", "IDIOM",
    "PROVERB", "NAME", "ABBR", "SYMBOL", "CHAR",
})

SECTION_ORDER: dict[str, tuple[str, ...]] = {
    "zh": ("现代释义", "成语释义", "中文释义", "古义考据", "中英释义", "中日释义"),
    "ja": ("中日释义", "日日释义", "日英释义"),
    "en": ("英中释义", "英英释义", "英日释义"),
}

DIRECTIONS_BY_LANG: dict[str, tuple[str, ...]] = {
    "zh": ("zh-zh", "zh-en", "zh-ja"),
    "ja": ("ja-zh", "ja-ja", "ja-en"),
    "en": ("en-zh", "en-en", "en-ja"),
}

FEATURES_BY_LANG: dict[str, tuple[str, ...]] = {
    "zh": ("multi_direction", "pinyin", "idioms", "classical", "examples"),
    "ja": ("multi_direction", "multi_reading", "pitch_accent", "examples"),
    "en": ("multi_direction", "dual_ipa", "phrases", "examples"),
}

INSERT_ENTRY_SQL = (
    "INSERT INTO entries (headword, normalized, reading, pitch, pos, "
    "source_name, sections_json, freq, is_phrase, readings_json, "
    "ipa_uk, ipa_us, ipa_same) "
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
)
INSERT_PHRASE_SQL = (
    "INSERT INTO phrases (phrase, normalized, first_token, word_count, "
    "headword) VALUES (?, ?, ?, ?, ?)"
)
INSERT_FORM_SQL = "INSERT INTO forms (form, lemma) VALUES (?, ?)"

_CHUNK_SIZE = 64 * 1024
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
  is_phrase INTEGER DEFAULT 0,
  readings_json TEXT DEFAULT '[]',
  ipa_uk TEXT DEFAULT '',
  ipa_us TEXT DEFAULT '',
  ipa_same INTEGER DEFAULT 0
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


def strip_trailing_punct(value: str) -> str:
    """Strip trailing whitespace and Unicode punctuation characters."""
    text = str(value or "").strip()
    while text and (
        text[-1].isspace()
        or unicodedata.category(text[-1]).startswith("P")
    ):
        text = text[:-1].rstrip()
    return text


def normalize_key(value: str, lang: str) -> str:
    """Normalize a dictionary headword/key for joins and lookup."""
    text = unicodedata.normalize("NFKC", str(value or ""))
    text = strip_trailing_punct(text)
    lang_key = str(lang or "").strip().lower()
    if lang_key == "en":
        text = " ".join(text.split()).casefold()
    elif lang_key == "ja":
        text = "".join(
            chr(ord(ch) - 0x60) if 0x30A1 <= ord(ch) <= 0x30F6 else ch
            for ch in text
        )
    return " ".join(text.split())


def clean_text(value: Any) -> str:
    """Remove NUL bytes, normalize newlines, and trim surrounding whitespace."""
    if value is None:
        return ""
    text = str(value).replace("\x00", "")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return text.strip()


def dedupe_strings(values: Iterable[Any]) -> list[str]:
    """Clean and deduplicate strings while preserving first-seen order."""
    out: list[str] = []
    seen: set[str] = set()
    for value in values:
        item = clean_text(value)
        if item and item not in seen:
            seen.add(item)
            out.append(item)
    return out


_POS_ALIASES: dict[str, str] = {}


def _register_pos(token: str, *aliases: str) -> None:
    for alias in aliases:
        _POS_ALIASES[_pos_base_key(alias)] = token


def _pos_base_key(value: Any) -> str:
    text = unicodedata.normalize("NFKC", clean_text(value))
    text = text.rstrip(".。 ")
    text = text.casefold()
    return re.sub(r"[\s_\-]+", "_", text).strip("_")


_register_pos("NOUN", "n", "noun", "common_noun", "名词", "名詞", "名")
_register_pos(
    "VERB", "v", "vt", "vi", "verb", "transitive_verb", "intransitive_verb",
    "动词", "動詞", "动", "動", "自五", "他五", "自一", "他一", "自他サ",
    "他サ", "自サ", "サ変", "サ变", "自动词", "他动词", "自動詞", "他動詞",
    "五段動詞", "一段動詞",
)
_register_pos(
    "ADJ", "adj", "a", "j", "adj_noun", "adjective", "adjectival_noun",
    "adj_na", "adj_i", "adj_no", "adj_pn", "adj_f", "na_adjective",
    "形容词", "形容詞", "形", "形动", "形動", "形容动词", "形容動詞",
    "連体詞", "连体词",
)
_register_pos("ADV", "adv", "r", "adverb", "副词", "副詞", "副")
_register_pos("PRON", "pron", "pronoun", "代词", "代詞", "代名詞", "代名词", "代")
_register_pos(
    "PREP", "prep", "preposition", "介词", "介詞", "前置词", "前置詞", "介",
)
_register_pos(
    "PART", "part", "postp", "postposition", "particle", "助词", "助詞",
    "后置词", "後置詞", "助",
)
_register_pos(
    "CONJ", "conj", "conjunction", "连词", "連詞", "连", "連", "接续", "接續",
    "接続", "接続詞", "接续词",
)
_register_pos(
    "INTJ", "intj", "interj", "interjection", "叹词", "嘆詞", "感叹", "感嘆",
    "感叹词", "感嘆詞", "感動詞", "叹", "嘆",
)
_register_pos("NUM", "num", "number", "numeral", "数", "數", "数词", "數詞", "数詞")
_register_pos("AUX", "aux", "auxiliary", "auxiliary_verb", "助动", "助動", "助动词", "助動詞")
_register_pos("DET", "det", "art", "article", "determiner", "冠词", "冠詞", "冠")
_register_pos(
    "PREFIX", "prefix", "pref", "affix", "前缀", "前綴", "接头", "接頭",
    "接頭詞", "接頭辞", "接頭語", "前缀词",
)
_register_pos(
    "SUFFIX", "suffix", "suff", "suf", "combining_form", "后缀", "後綴",
    "接尾", "接尾詞", "接尾辞", "接尾語", "后缀词",
)
_register_pos(
    "COUNTER", "counter", "classifier", "量词", "量詞", "量", "助数詞", "助数词",
)
_register_pos(
    "PHRASE", "phrase", "prep_phrase", "prepositional_phrase", "expression",
    "短语", "短語", "词组", "詞組", "惯用", "慣用", "惯用语", "慣用語",
    "連語", "连语", "熟语", "熟語", "慣用句", "惯用句",
)
_register_pos("IDIOM", "idiom", "成语", "成語", "成句", "四字熟語", "四字熟语")
_register_pos("PROVERB", "proverb", "谚语", "諺語", "谚", "諺", "格言", "ことわざ")
_register_pos(
    "NAME", "name", "proper_noun", "专名", "專名", "专有名词", "專有名詞",
    "固有名詞", "固有名词",
)
_register_pos(
    "ABBR", "abbr", "abbrev", "abbreviation", "缩写", "縮寫", "缩略", "縮略",
    "略语", "略語",
)
_register_pos(
    "SYMBOL", "symbol", "punct", "punctuation", "标点", "標點", "符号", "符號",
    "记号", "記號",
)
_register_pos("CHAR", "char", "character", "hanzi", "kanji", "汉字", "漢字")

_ECDICT_POS_MAP = {
    "n": "NOUN", "v": "VERB", "j": "ADJ", "a": "ADJ", "r": "ADV",
    "i": "PREP", "c": "CONJ", "p": "PRON", "u": "INTJ", "m": "NUM",
    "d": "DET", "t": "PART", "x": "AUX",
}
_ECDICT_SEGMENT_RE = re.compile(r"([a-z]+)\s*:\s*(\d+(?:\.\d+)?)\s*%?", re.I)


def parse_ecdict_pos(raw_pos: Any, headword: str = "") -> str:
    """Parse ECDICT ratios such as ``v:14/n:86`` into canonical POS."""
    text = clean_text(raw_pos)
    if not text:
        return ""
    entries: list[tuple[float, int, str]] = []
    for index, match in enumerate(_ECDICT_SEGMENT_RE.finditer(text)):
        token = _ECDICT_POS_MAP.get(match.group(1).lower())
        if token:
            entries.append((float(match.group(2)), index, token))
    entries.sort(key=lambda item: (-item[0], item[1]))
    out: list[str] = []
    for _, _, token in entries:
        if token not in out:
            out.append(token)
        if len(out) == 2:
            break
    return " · ".join(out)


def _looks_like_ecdict_pos(text: str) -> bool:
    parts = [part.strip() for part in text.split("/") if part.strip()]
    return bool(parts) and all(
        re.fullmatch(r"[nvarjcipumdtx]\s*:\s*\d+(?:\.\d+)?\s*%?", part, re.I)
        for part in parts
    )


def _strip_pos_note(text: str) -> str:
    return re.sub(
        r"\s*[\(（\[【][^\(（\[【\)）\]】]*[\)）\]】]\s*", " ", text
    ).strip()


def _canonicalize_pos_part(raw: str, headword: str) -> str:
    key = _pos_base_key(raw)
    token = _POS_ALIASES.get(key, "")
    if not token and "_" in key:
        token = _POS_ALIASES.get(key.replace("_", ""), "")
    if not token:
        note_stripped = _strip_pos_note(clean_text(raw))
        if note_stripped and note_stripped != clean_text(raw):
            token = _POS_ALIASES.get(_pos_base_key(note_stripped), "")
    if not token:
        if key.endswith(("助動詞", "助动词")):
            token = "AUX"
        elif key.endswith(("形容動詞", "形容动词", "形容詞", "形容词")):
            token = "ADJ"
        elif key.endswith(("副詞", "副词")):
            token = "ADV"
        elif key.endswith(("助詞", "助词")):
            token = "PART"
        elif key.endswith(("動詞", "动词")):
            token = "VERB"
        elif key.endswith(("接続詞", "接续词", "連詞", "连词")):
            token = "CONJ"
        elif key.endswith(("代名詞", "代名词")):
            token = "PRON"
        elif key.endswith(("名詞", "名词")):
            token = "NOUN"
    if token == "CHAR" and len(str(headword or "").strip()) != 1:
        return ""
    return token


def normalize_pos(raw_pos: Any, headword: str = "") -> str:
    """Map heterogeneous POS labels into 1-2 canonical uppercase tokens."""
    if raw_pos is None:
        return ""
    if isinstance(raw_pos, (list, tuple, set, frozenset)):
        out: list[str] = []
        for item in raw_pos:
            value = normalize_pos(item, headword)
            for token in value.split(" · "):
                if token and token not in out:
                    out.append(token)
        return " · ".join(out[:2])

    text = unicodedata.normalize("NFKC", clean_text(raw_pos))
    if not text:
        return ""
    if _looks_like_ecdict_pos(text):
        return parse_ecdict_pos(text, headword)

    out = []
    parts = re.split(r"\s*[·/、・]\s*", text)
    for part in parts:
        token = _canonicalize_pos_part(part, headword)
        if token and token not in out:
            out.append(token)
    return " · ".join(out[:2])


_LEADING_TAG_RE = re.compile(
    r"^(?P<open>[\[〈<【])(?P<inner>[^\]〉>】\r\n]{1,24})(?P<close>[\]〉>】])"
)
_TAG_CLOSERS = {"[": "]", "〈": "〉", "<": ">", "【": "】"}
_PURE_POS_TAG_KEYS = {
    "名", "动", "動", "形", "副", "代", "数", "數", "量", "介", "连",
    "連", "助", "叹", "嘆", "感", "冠", "缩", "縮", "专", "專", "拟", "擬",
    "自", "他", "n", "v", "adj", "adv", "pron", "prep", "conj", "part",
    "postp", "intj", "num", "aux", "det",
}


def _is_pure_pos_tag(inner: str) -> bool:
    key = _pos_base_key(inner)
    if key in _PURE_POS_TAG_KEYS:
        return True
    return bool(normalize_pos(inner, ""))


def extract_domain_tag(gloss: str) -> tuple[str, str]:
    """Extract a leading domain/register tag and strip leading POS markers."""
    text = clean_text(gloss)
    domain = ""
    while text:
        match = _LEADING_TAG_RE.match(text)
        if not match:
            break
        if _TAG_CLOSERS.get(match.group("open")) != match.group("close"):
            break
        tag = match.group(0)
        inner = match.group("inner").strip()
        if not inner:
            break
        tail = text[match.end():].lstrip()
        if _is_pure_pos_tag(inner):
            text = tail.lstrip("：:，, \t")
            continue
        if not domain and len(tag) <= 6:
            domain = tag
            text = tail.lstrip("：:，, \t")
            continue
        break
    text = re.sub(r"^[：:]\s*", "", text).strip()
    return domain, text


_NUMBERING_RE = re.compile(
    r"^(?:"
    r"[（(]\s*\d+\s*[）)][.．、:：]?"
    r"|\d+(?:[)）]|[.．:：](?!\d)|、)"
    r"|\d+[ \t\u3000]+"
    r"|[\u2460-\u2473\u2474-\u2487\u2488-\u249b][.．、)）:：]?"
    r"|[一二三四五六七八九十]+[、.．)）:：]"
    r")[ \t\u3000]*"
)
_CLOSING_QUOTE_PAIRS = {
    "”": "“", "’": "‘", "」": "「", "』": "『", "》": "《",
    '"': '"', "'": "'", "＂": "＂",
}


def strip_leading_numbering(text: str) -> str:
    """Strip residual list numbering and repair dangling quote/diamond noise."""
    value = clean_text(text)
    if not value:
        return ""
    for _ in range(20):
        previous = value
        value = value.lstrip("◇ \t\u3000")
        match = _NUMBERING_RE.match(value)
        if match:
            value = value[match.end():].lstrip()
        if value == previous:
            break

    if "◇" in value:
        value = re.sub(r"\s*◇+\s*", "；", value)
        value = re.sub(r"；{2,}", "；", value).strip()
        value = value.rstrip("；").rstrip()

    while value and value[-1] in _CLOSING_QUOTE_PAIRS:
        close = value[-1]
        opening = _CLOSING_QUOTE_PAIRS[close]
        unmatched = (
            value.count(close) % 2 == 1
            if close == opening
            else value.count(close) > value.count(opening)
        )
        if not unmatched:
            break
        value = value[:-1].rstrip()
    return value


_PLACEHOLDER_EXAMPLES = frozenset({
    "", "无", "暂无", "无。", "暂无。", "-", "--", "—", "n/a", "none",
    "null", "无翻译", "暂无翻译", "暂无例句", "无例句",
})
_PLACEHOLDER_TRANSLATION_RE = re.compile(
    r"^\(?\s*please\s+add\s+(?:an?\s+)?(?:english\s+)?translation\b.*$",
    re.I,
)


def _is_bogus_example(value: str) -> bool:
    key = value.strip().casefold()
    base = key.rstrip(".。!?！？")
    return (
        key in _PLACEHOLDER_EXAMPLES
        or base in _PLACEHOLDER_EXAMPLES
        or bool(_PLACEHOLDER_TRANSLATION_RE.fullmatch(key))
    )


def _as_items(value: Any) -> Iterable[Any]:
    if value is None:
        return ()
    if isinstance(value, (str, dict)):
        return (value,)
    try:
        iter(value)
    except TypeError:
        return (value,)
    return value


def clean_examples(
    raw_examples: Iterable[Any],
    *,
    limit: int = MAX_EXAMPLES,
    max_chars: int = MAX_EXAMPLE_CHARS,
) -> list[dict[str, str]]:
    """Return structured, concise, deduplicated examples."""
    if limit <= 0:
        return []
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for raw in _as_items(raw_examples):
        if isinstance(raw, str):
            text = clean_text(raw)
            reading = ""
            translation = ""
        elif isinstance(raw, dict):
            text = clean_text(raw.get("text") or raw.get("example") or "")
            reading = clean_text(raw.get("roman") or raw.get("reading") or "")
            translation = clean_text(raw.get("translation") or "")
        else:
            continue
        if not text or _is_bogus_example(text):
            continue
        if translation and _is_bogus_example(translation):
            translation = ""
        if reading and _is_bogus_example(reading):
            reading = ""
        if len(text) > max_chars:
            if max_chars <= 0:
                continue
            text = (
                "…" if max_chars == 1
                else text[: max_chars - 1].rstrip() + "…"
            )
        if text in seen:
            continue
        seen.add(text)
        out.append({
            "text": text,
            "reading": reading,
            "translation": translation,
        })
        if len(out) >= limit:
            break
    return out


_BARE_NUMBER_GLOSS_RE = re.compile(r"[\d⒈-⒛①-⑳.\s]+")


def _sense_key(gloss: str) -> str:
    text = unicodedata.normalize("NFKC", clean_text(gloss))
    return " ".join(text.casefold().split())


def _clean_gloss_and_domain(
    raw_gloss: Any, raw_domain: Any = ""
) -> tuple[str, str]:
    gloss = clean_text(raw_gloss)
    domain = clean_text(raw_domain)
    cleaned = gloss
    for _ in range(5):
        cleaned = strip_leading_numbering(cleaned)
        tag_domain, cleaned = extract_domain_tag(cleaned)
        if not domain and tag_domain:
            domain = tag_domain
        cleaned = cleaned.lstrip("；; \t").strip()
        if cleaned == gloss:
            break
        gloss = cleaned
    return cleaned, domain


def dedupe_senses(
    senses: Iterable[dict[str, Any]],
    *,
    limit: int = MAX_EXAMPLES,
) -> list[dict[str, Any]]:
    """Clean, reject empty glosses, and deduplicate rich senses."""
    merged: list[dict[str, Any]] = []
    by_key: dict[str, int] = {}
    for sense in _as_items(senses):
        if isinstance(sense, str):
            sense = {"gloss": sense}
        if not isinstance(sense, dict):
            continue
        gloss, domain = _clean_gloss_and_domain(
            sense.get("gloss"), sense.get("domain") or ""
        )
        reading = clean_text(sense.get("reading") or "")
        if not gloss or _BARE_NUMBER_GLOSS_RE.fullmatch(gloss):
            continue
        examples = clean_examples(sense.get("examples"), limit=limit)
        key = _sense_key(gloss)
        if key and key in by_key:
            existing = merged[by_key[key]]
            if domain and not existing.get("domain"):
                existing["domain"] = domain
            if reading and not existing.get("reading"):
                existing["reading"] = reading
            existing["examples"] = clean_examples(
                [*existing.get("examples", []), *examples], limit=limit
            )
            continue
        item: dict[str, Any] = {"gloss": gloss}
        if domain:
            item["domain"] = domain
        if reading:
            item["reading"] = reading
        item["examples"] = examples
        if key:
            by_key[key] = len(merged)
        merged.append(item)
    return merged


def make_rich_section(
    label: str,
    pos: str,
    senses: Iterable[Any],
    *,
    headword: str = "",
) -> dict[str, Any] | None:
    """Build a Schema v4 section from raw string or dict senses."""
    merged = dedupe_senses(senses)
    if not merged:
        return None
    return {
        "label": clean_text(label),
        "pos": normalize_pos(pos, headword),
        "items": merged,
    }


def _gloss_matches(left: str, right: str) -> bool:
    a = _sense_key(left)
    b = _sense_key(right)
    if not a or not b:
        return False
    if a == b:
        return True
    return min(len(a), len(b)) >= 12 and (a in b or b in a)


def merge_senses_into_sections(
    sections: list[dict[str, Any]],
    label: str,
    pos: str,
    senses: Iterable[dict[str, Any]],
    *,
    headword: str = "",
    append_without_examples: bool = False,
) -> bool:
    """Merge examples/senses into a labelled section, preserving order."""
    clean_senses = dedupe_senses(senses)
    if not clean_senses:
        return False
    label_text = clean_text(label)
    target: dict[str, Any] | None = None
    for section in sections:
        if isinstance(section, dict) and section.get("label") == label_text:
            target = section
            break
    if target is None:
        target = {
            "label": label_text,
            "pos": normalize_pos(pos, headword),
            "items": [],
        }
        sections.append(target)
    items = target.setdefault("items", [])
    changed = False
    for sense in clean_senses:
        gloss = clean_text(sense.get("gloss"))
        domain = clean_text(sense.get("domain"))
        reading = clean_text(sense.get("reading"))
        examples = clean_examples(sense.get("examples"))
        if not gloss and not examples:
            continue
        match: dict[str, Any] | None = None
        for item in items:
            if isinstance(item, dict) and _gloss_matches(
                str(item.get("gloss") or ""), gloss
            ):
                match = item
                break
        if match is not None:
            if domain and not match.get("domain"):
                match["domain"] = domain
                changed = True
            if reading and not match.get("reading"):
                match["reading"] = reading
                changed = True
            if examples:
                merged_examples = clean_examples(
                    [*(match.get("examples") or []), *examples]
                )
                if merged_examples != (match.get("examples") or []):
                    match["examples"] = merged_examples
                    changed = True
            continue
        if examples or append_without_examples:
            item: dict[str, Any] = {"gloss": gloss}
            if domain:
                item["domain"] = domain
            if reading:
                item["reading"] = reading
            item["examples"] = examples
            items.append(item)
            changed = True
    if not items:
        sections.remove(target)
        return False
    return changed


def order_sections(
    sections: Iterable[dict[str, Any] | None], lang: str
) -> list[dict[str, Any]]:
    """Filter empty sections and order known labels by language schema."""
    order = SECTION_ORDER.get(str(lang or "").strip().lower(), ())
    positions = {label: index for index, label in enumerate(order)}
    cleaned = [
        section for section in sections
        if isinstance(section, dict) and section.get("items")
    ]
    cleaned.sort(
        key=lambda section: positions.get(
            str(section.get("label") or ""), len(order)
        )
    )
    return cleaned


def sections_json(
    sections: Iterable[dict[str, Any] | None], lang: str = ""
) -> str:
    """Serialize sections with compact JSON, optionally applying schema order."""
    if str(lang or "").strip():
        ordered = order_sections(sections, lang)
    else:
        ordered = [
            section for section in sections
            if isinstance(section, dict) and section.get("items")
        ]
    return json.dumps(ordered, ensure_ascii=False, separators=(",", ":"))


def phrase_parts(
    phrase: str, normalized: str, lang: str
) -> tuple[str, str, str, int, str]:
    """Return the five ``phrases`` table columns for a phrase entry."""
    if str(lang or "").strip().lower() == "en":
        tokens = normalized.split()
        first_token = tokens[0] if tokens else normalized
        word_count = max(1, len(tokens))
    else:
        first_token = normalized[:2] if len(normalized) >= 2 else normalized
        word_count = max(1, len(normalized.split()))
    return phrase, normalized, first_token, word_count, phrase


def en_phrase_word_count(headword: str) -> int:
    """Return English word count for 2-7 word entries, otherwise zero."""
    parts = str(headword or "").strip().split()
    if len(parts) < 2 or len(parts) > MAX_PHRASE_WORDS:
        return 0
    return len(parts)


def open_build_db(db_path: Path) -> sqlite3.Connection:
    """Create a fresh Schema v4 SQLite build database with fast PRAGMAs."""
    path = Path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    for candidate in (
        path,
        Path(f"{path}-wal"),
        Path(f"{path}-shm"),
        Path(f"{path}-journal"),
    ):
        candidate.unlink(missing_ok=True)
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=OFF").fetchone()
    conn.execute("PRAGMA synchronous=OFF").fetchone()
    conn.execute("PRAGMA temp_store=MEMORY").fetchone()
    conn.executescript(_TABLES_SQL)
    conn.commit()
    return conn


def create_indexes(conn: sqlite3.Connection) -> None:
    """Create all six lookup indexes used by the dictionary engine."""
    conn.executescript(_INDEXES_SQL)


def finalize_db(
    conn: sqlite3.Connection,
    lang: str,
    entry_count: int,
    sources: str,
    phrase_count: int = 0,
    example_entries: int = 0,
    warnings: list[str] | None = None,
    *,
    directions: Iterable[str] | None = None,
    features: Iterable[str] | None = None,
) -> None:
    """Write metadata, add indexes, and vacuum a portable final database."""
    conn.commit()
    create_indexes(conn)
    conn.commit()
    lang_key = str(lang or "").strip().lower()
    dir_list = (
        dedupe_strings(directions)
        if directions is not None
        else list(DIRECTIONS_BY_LANG.get(lang_key, ()))
    )
    feat_list = (
        dedupe_strings(features)
        if features is not None
        else list(FEATURES_BY_LANG.get(lang_key, ()))
    )
    meta = (
        ("schema_version", SCHEMA_VERSION),
        ("lang", str(lang or "")),
        ("entry_count", str(int(entry_count or 0))),
        ("phrase_count", str(int(phrase_count or 0))),
        ("example_entries", str(int(example_entries or 0))),
        ("updated_at", str(int(time.time()))),
        ("sources", str(sources or "")),
        (
            "warnings_json",
            json.dumps(list(warnings or []), ensure_ascii=False),
        ),
        (
            "directions_json",
            json.dumps(dir_list, ensure_ascii=False),
        ),
        (
            "features_json",
            json.dumps(feat_list, ensure_ascii=False),
        ),
    )
    conn.executemany(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", meta
    )
    conn.commit()
    conn.execute("PRAGMA journal_mode=DELETE").fetchone()
    conn.execute("VACUUM")
    conn.commit()


def iter_json_array(path: Path) -> Iterator[Any]:
    """Yield the elements of a JSON array (or a single top-level JSON value)."""
    text = Path(path).read_text(encoding="utf-8-sig")
    decoder = json.JSONDecoder()
    index = 0
    size = len(text)
    while index < size and text[index].isspace():
        index += 1
    if index >= size:
        return
    if text[index] != "[":
        value, _ = decoder.raw_decode(text, index)
        yield value
        return
    index += 1
    while index < size:
        while index < size and text[index].isspace():
            index += 1
        if index >= size or text[index] == "]":
            break
        value, index = decoder.raw_decode(text, index)
        yield value
        while index < size and text[index].isspace():
            index += 1
        if index < size and text[index] == ",":
            index += 1
        elif index < size and text[index] == "]":
            break
        else:
            raise ValueError(f"JSON 数组格式错误: {path}")


def iter_kaikki_jsonl(path: Path) -> Iterator[dict[str, Any]]:
    """Stream dict rows from a Kaikki JSONL file, optionally gzip-compressed."""
    source = Path(path)
    with source.open("rb") as probe:
        compressed = probe.read(2) == b"\x1f\x8b"
    opener = gzip.open if compressed else open
    try:
        with opener(
            source, "rt", encoding="utf-8", errors="replace"
        ) as handle:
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
            f"Kaikki JSONL 文件损坏或未下载完整: {source}"
        ) from exc


def kaikki_senses(
    record: dict[str, Any],
    *,
    split_combined: bool = False,
    headword: str = "",
) -> list[dict[str, Any]]:
    """Extract rich, Schema v3-normalized senses from a Kaikki record."""
    if not isinstance(record, dict):
        return []
    out: list[dict[str, Any]] = []
    for sense in _as_items(record.get("senses")):
        if not isinstance(sense, dict):
            continue
        glosses = sense.get("glosses") or sense.get("raw_glosses") or []
        gloss = "；".join(dedupe_strings(_as_items(glosses)))
        raw_examples: list[dict[str, str]] = []
        for raw in _as_items(sense.get("examples")):
            if not isinstance(raw, dict):
                continue
            text = clean_text(raw.get("text") or raw.get("example") or "")
            if not text:
                continue
            translation = clean_text(raw.get("translation") or "")
            if split_combined and not translation and "\u3000" in text:
                left, right = text.split("\u3000", 1)
                if left.strip() and right.strip():
                    text, translation = left.strip(), right.strip()
            reading = clean_text(raw.get("roman") or raw.get("reading") or "")
            raw_examples.append({
                "text": text,
                "reading": reading,
                "translation": translation,
            })
        examples = clean_examples(raw_examples)
        if not gloss and not examples:
            continue
        out.append({"gloss": gloss, "examples": examples})
    return dedupe_senses(out)


_IPA_CHAR_REPLACEMENTS = str.maketrans({
    "\u04d9": "ə",  # Cyrillic schwa ә -> Latin ə
    "\u04d8": "ə",  # Cyrillic capital schwa Ә -> Latin ə
    "\u0430": "a",  # Cyrillic а -> Latin a
    "\u0435": "e",  # Cyrillic е -> Latin e
    "\u043e": "o",  # Cyrillic о -> Latin o
    "\u0456": "i",  # Cyrillic і -> Latin i
})
_IPA_STRIP_CHARS = frozenset({
    "\u200b", "\u200c", "\u200d", "\u200e", "\u200f",
    "\ufeff", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2060",
})
_UK_IPA_TAGS = frozenset({
    "uk", "received-pronunciation", "rp", "british", "england",
    "southern-british", "british-english", "uk-english",
})
_US_IPA_TAGS = frozenset({
    "us", "general-american", "ga", "american", "north-america",
    "american-english", "us-english",
})
_UNCOMMON_READING_TAGS = frozenset({
    "archaic", "historical", "obsolete", "dated", "outdated", "rare",
    "literary", "旧仮名", "古語", "古", "廃用",
})


def normalize_ipa(raw: str) -> str:
    """Clean legacy IPA symbols, strip control chars, and wrap with ``/.../``."""
    if raw is None:
        return ""
    text = clean_text(raw)
    if not text:
        return ""
    text = "".join(
        ch for ch in text
        if ch not in _IPA_STRIP_CHARS and unicodedata.category(ch) != "Cc"
    )
    text = text.translate(_IPA_CHAR_REPLACEMENTS)
    text = re.sub(r"(?<=[^\s/\[])[:]", "ː", text)
    text = " ".join(text.split())
    inner = text.strip("/[] \t")
    if not inner:
        return ""
    return f"/{inner}/"


def _normalize_ipa_tag(tag: Any) -> str:
    return re.sub(r"[\s_]+", "-", clean_text(tag).casefold()).strip("-")


def kaikki_ipa_pair(record: dict[str, Any]) -> tuple[str, str, str]:
    """Split Kaikki ``sounds`` strictly by regional tag into ``(uk, us, generic)``."""
    if not isinstance(record, dict):
        return ("", "", "")
    ipa_uk = ""
    ipa_us = ""
    untagged_generic = ""
    fallback_generic = ""
    for sound in _as_items(record.get("sounds")):
        if not isinstance(sound, dict):
            continue
        ipa = normalize_ipa(sound.get("ipa") or "")
        if not ipa or len(ipa) > 64:
            continue
        tag_set = {
            normalized
            for raw_tag in _as_items(sound.get("tags"))
            if (normalized := _normalize_ipa_tag(raw_tag))
        }
        is_uk = bool(tag_set & _UK_IPA_TAGS)
        is_us = bool(tag_set & _US_IPA_TAGS)
        if is_uk and not ipa_uk:
            ipa_uk = ipa
        if is_us and not ipa_us:
            ipa_us = ipa
        if not is_uk and not is_us:
            if not tag_set and not untagged_generic:
                untagged_generic = ipa
            elif not fallback_generic:
                fallback_generic = ipa
    return (ipa_uk, ipa_us, untagged_generic or fallback_generic)


def kaikki_ipa(record: dict[str, Any]) -> str:
    """Return the first concise IPA pronunciation from a Kaikki record."""
    if not isinstance(record, dict):
        return ""
    for sound in _as_items(record.get("sounds")):
        if not isinstance(sound, dict):
            continue
        ipa = clean_text(sound.get("ipa"))
        if ipa and len(ipa) <= 64:
            return ipa
    return ""


def _normalize_pitch_list(raw_pitch: Any) -> list[str]:
    if raw_pitch is None:
        return []
    parts: list[str] = []
    if isinstance(raw_pitch, str):
        parts.extend(re.split(r"[/,、\s]+", raw_pitch))
    else:
        for item in _as_items(raw_pitch):
            text = clean_text(item)
            if text:
                parts.extend(re.split(r"[/,、\s]+", text))
    return dedupe_strings(parts)


def _prefer_hiragana(current: str, candidate: str) -> str:
    if not current:
        return candidate
    if not candidate:
        return current
    cur_has_kata = bool(re.search(r"[\u30a1-\u30f6]", current))
    cand_has_kata = bool(re.search(r"[\u30a1-\u30f6]", candidate))
    if cur_has_kata and not cand_has_kata:
        return candidate
    return current


def _reading_sort_key(item: dict[str, Any], index: int) -> tuple[Any, ...]:
    has_common_flag = 0 if item["common"] else 1
    rank = int(item["freq_rank"])
    rank_key = (0, rank) if rank > 0 else (1, 999999999)
    tag_keys = {str(tag).strip().casefold() for tag in item["tags"]}
    is_uncommon_tag = 1 if (tag_keys & _UNCOMMON_READING_TAGS) else 0
    has_senses = 0 if item["senses_hint"] else 1
    has_pitch = 0 if item["pitch"] else 1
    reading = item["reading"]
    is_katakana_only = (
        1
        if re.search(r"[\u30a1-\u30f6]", reading)
        and not re.search(r"[\u3041-\u3096]", reading)
        else 0
    )
    return (
        has_common_flag,
        rank_key,
        is_uncommon_tag,
        has_senses,
        has_pitch,
        is_katakana_only,
        index,
    )


def _normalize_and_sort_readings(
    readings: Iterable[dict[str, Any]],
) -> list[dict[str, Any]]:
    merged: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for raw in _as_items(readings):
        if not isinstance(raw, dict):
            continue
        reading = clean_text(raw.get("reading") or raw.get("kana"))
        kana = clean_text(raw.get("kana"))
        if not reading and not kana:
            continue
        if not kana:
            kana = normalize_key(reading, "ja")
        if not reading:
            reading = kana
        key = (normalize_key(kana, "ja") or kana or reading).casefold()
        if not key:
            continue
        pitch = _normalize_pitch_list(raw.get("pitch"))
        tags = dedupe_strings(_as_items(raw.get("tags")))
        senses_hint = dedupe_strings(_as_items(raw.get("senses_hint")))
        common = bool(raw.get("common")) or any(
            t.casefold() == "common" for t in tags
        )
        try:
            freq_rank = max(0, int(raw.get("freq_rank") or 0))
        except (TypeError, ValueError):
            freq_rank = 0

        existing = merged.get(key)
        if existing is None:
            merged[key] = {
                "reading": reading,
                "kana": kana,
                "pitch": pitch,
                "common": common,
                "freq_rank": freq_rank,
                "tags": tags,
                "senses_hint": senses_hint,
            }
            order.append(key)
        else:
            existing["reading"] = _prefer_hiragana(existing["reading"], reading)
            existing["pitch"] = dedupe_strings([*existing["pitch"], *pitch])
            existing["common"] = existing["common"] or common
            if freq_rank > 0:
                existing["freq_rank"] = (
                    freq_rank
                    if existing["freq_rank"] <= 0
                    else min(existing["freq_rank"], freq_rank)
                )
            existing["tags"] = dedupe_strings([*existing["tags"], *tags])
            existing["senses_hint"] = dedupe_strings(
                [*existing["senses_hint"], *senses_hint]
            )

    items = [merged[key] for key in order]
    indexed = list(enumerate(items))
    indexed.sort(key=lambda pair: _reading_sort_key(pair[1], pair[0]))
    return [item for _, item in indexed]


def select_primary_reading(readings: list[dict[str, Any]]) -> tuple[str, str]:
    """Select ``(primary_reading, primary_pitch)`` by common > freq_rank > normal."""
    sorted_items = _normalize_and_sort_readings(readings)
    if not sorted_items:
        return ("", "")
    primary = sorted_items[0]
    return (primary["reading"], "/".join(primary["pitch"]))


def build_readings_json(readings: list[dict[str, Any]]) -> str:
    """Serialize deduplicated, priority-ordered readings into compact JSON."""
    sorted_items = _normalize_and_sort_readings(readings)
    return json.dumps(sorted_items, ensure_ascii=False, separators=(",", ":"))


class _PermanentDownloadError(RuntimeError):
    pass


def _file_size(path: Path) -> int:
    try:
        return path.stat().st_size if path.is_file() else 0
    except OSError:
        return 0


def _download_ssl_context() -> ssl.SSLContext:
    context = ssl.create_default_context()
    context.options |= getattr(ssl, "OP_IGNORE_UNEXPECTED_EOF", 0)
    return context


def _response_status(response: Any) -> int:
    status = getattr(response, "status", None)
    if status is None and hasattr(response, "getcode"):
        status = response.getcode()
    return int(status) if status is not None else 200


def _header(headers: Any, name: str) -> str:
    if headers is None or not hasattr(headers, "items"):
        return ""
    target = name.lower()
    for key, value in headers.items():
        if str(key).lower() == target:
            return str(value).strip()
    return ""


def _int_header(headers: Any, name: str) -> int:
    raw = _header(headers, name)
    return int(raw) if raw.isdigit() else 0


def _download_urllib(url: str, part: Path, timeout: float) -> None:
    context = _download_ssl_context()
    for _ in range(2):
        offset = _file_size(part)
        headers = {
            "User-Agent": UA,
            "Accept": "*/*",
            "Accept-Encoding": "identity",
        }
        if offset > 0:
            headers["Range"] = f"bytes={offset}-"
        request = urlrequest.Request(url, headers=headers)
        response: Any = None
        try:
            try:
                response = urlrequest.urlopen(
                    request, timeout=timeout, context=context
                )
            except urlerror.HTTPError as exc:
                if exc.code == 416 and offset > 0:
                    content_range = _header(
                        exc.headers, "Content-Range"
                    )
                    match = re.fullmatch(
                        r"\s*bytes\s+\*/(\d+)\s*", content_range, re.I
                    )
                    exc.close()
                    if match and int(match.group(1)) == offset:
                        return
                    part.unlink(missing_ok=True)
                    continue
                code = int(exc.code or 0)
                exc.close()
                if 400 <= code < 500 and code not in (408, 429):
                    raise _PermanentDownloadError(
                        f"HTTP {code}"
                    ) from exc
                raise RuntimeError(f"HTTP {code}") from exc

            status = _response_status(response)
            response_headers = getattr(response, "headers", None)
            content_length = _int_header(
                response_headers, "Content-Length"
            )
            content_range = _header(response_headers, "Content-Range")
            expected_written = 0
            expected_total = 0
            if status == 206:
                match = re.fullmatch(
                    r"\s*bytes\s+(\d+)-(\d+)/(\d+|\*)\s*",
                    content_range,
                    re.I,
                )
                if match:
                    start = int(match.group(1))
                    end = int(match.group(2))
                    total = 0 if match.group(3) == "*" else int(match.group(3))
                    if (
                        start != offset
                        or end < start
                        or (total > 0 and end >= total)
                    ):
                        part.unlink(missing_ok=True)
                        raise RuntimeError("invalid Content-Range")
                    mode = "ab"
                    expected_written = content_length or (end - start + 1)
                    expected_total = total or (offset + expected_written)
                else:
                    mode = "ab"
                    expected_written = content_length
                    expected_total = (
                        offset + content_length if content_length else 0
                    )
            elif status == 200:
                mode = "wb"
                expected_written = content_length
                expected_total = content_length
            else:
                raise RuntimeError(f"unexpected HTTP status {status}")

            written = 0
            with part.open(mode) as out:
                while True:
                    try:
                        chunk = response.read(_CHUNK_SIZE)
                    except IncompleteRead as exc:
                        if exc.partial:
                            out.write(exc.partial)
                            written += len(exc.partial)
                        raise
                    if not chunk:
                        break
                    out.write(chunk)
                    written += len(chunk)
            final_size = _file_size(part)
            if final_size <= 0:
                raise RuntimeError("empty response")
            if expected_written > 0 and written < expected_written:
                raise RuntimeError("incomplete response")
            if expected_total > 0 and final_size < expected_total:
                raise RuntimeError("incomplete response")
            if (
                status == 206
                and expected_total > 0
                and final_size > expected_total
            ):
                part.unlink(missing_ok=True)
                raise RuntimeError("oversized response")
            return
        finally:
            if response is not None:
                try:
                    response.close()
                except Exception:
                    pass


def _download_curl(url: str, part: Path, timeout: float) -> None:
    curl = shutil.which("curl")
    if not curl:
        raise RuntimeError("curl unavailable")
    for _ in range(2):
        offset = _file_size(part)
        command = [
            curl, "--fail", "--location", "--silent", "--show-error",
            "--connect-timeout", str(max(1.0, float(timeout))),
            "--speed-time", "60", "--speed-limit", "1",
            "--user-agent", UA,
            "--header", "Accept-Encoding: identity",
        ]
        if offset > 0:
            command.extend(["--continue-at", str(offset)])
        command.extend(["--output", str(part), url])
        completed = subprocess.run(
            command,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        if completed.returncode == 0:
            if _file_size(part) <= 0:
                raise RuntimeError("curl returned an empty file")
            return
        detail = " ".join((completed.stderr or "").split())
        lower = detail.casefold()
        if offset > 0 and (
            completed.returncode == 33
            or "416" in detail
            or "range" in lower
            or "resume" in lower
        ):
            part.unlink(missing_ok=True)
            continue
        raise RuntimeError(
            f"curl exited {completed.returncode}: {detail[-300:]}"
        )


def download_url(
    url: str,
    dst: Path,
    *,
    retries: int = 5,
    timeout: float = 60.0,
) -> Path:
    """Download to a resumable ``.part`` file, then atomically replace ``dst``."""
    target = Path(dst)
    if target.is_file() and target.stat().st_size > 0:
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(target.name + ".part")
    attempts = max(1, int(retries))
    curl_available = bool(shutil.which("curl"))
    last_error: BaseException | None = None
    for attempt in range(attempts):
        try:
            _download_urllib(url, part, timeout)
            if _file_size(part) > 0:
                os.replace(part, target)
                return target
            raise RuntimeError("empty download")
        except _PermanentDownloadError:
            raise
        except Exception as exc:
            last_error = exc
        if curl_available:
            try:
                _download_curl(url, part, timeout)
                os.replace(part, target)
                return target
            except Exception as exc:
                last_error = exc
        if attempt + 1 < attempts:
            time.sleep(min(2 ** attempt, 10))
    raise RuntimeError(f"下载失败: {url}: {last_error}") from last_error


def _open_tsv(path: Path) -> Any:
    with path.open("rb") as probe:
        compressed = probe.read(3) == b"BZh"
    if compressed or path.name.lower().endswith(".bz2"):
        return bz2.open(path, "rt", encoding="utf-8", errors="replace")
    return path.open("r", encoding="utf-8", errors="replace")


def load_tatoeba_sentences(path: Path) -> dict[str, str]:
    """Stream a Tatoeba ``id<TAB>lang<TAB>text`` TSV into an id->text map."""
    source = Path(path)
    sentences: dict[str, str] = {}
    with _open_tsv(source) as handle:
        for raw_line in handle:
            line = raw_line.rstrip("\r\n")
            if not line:
                continue
            parts = line.split("\t", 2)
            if len(parts) < 3:
                continue
            sentence_id = parts[0].strip()
            lang = parts[1].strip().lower()
            text = parts[2].strip()
            if sentence_id == "id" and lang == "lang":
                continue
            if sentence_id and text:
                sentences[sentence_id] = text
    return sentences


def load_tatoeba_bilingual(
    src_path: Path,
    tgt_path: Path,
    links_path: Path,
    *,
    max_len: int = 120,
) -> list[tuple[str, str]]:
    """Join Tatoeba links into concise, unique bilingual sentence pairs."""
    src_sentences = load_tatoeba_sentences(src_path)
    tgt_sentences = load_tatoeba_sentences(tgt_path)
    pairs: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    with _open_tsv(Path(links_path)) as handle:
        for raw_line in handle:
            line = raw_line.rstrip("\r\n")
            if not line:
                continue
            parts = line.split("\t", 2)
            if len(parts) < 2:
                continue
            src_id = parts[0].strip()
            tgt_id = parts[1].strip()
            src = src_sentences.get(src_id, "").strip()
            tgt = tgt_sentences.get(tgt_id, "").strip()
            if not src or not tgt or not (3 <= len(src) <= max_len):
                continue
            pair = (src, tgt)
            if pair in seen:
                continue
            seen.add(pair)
            pairs.append(pair)
    return pairs


def compress_and_hash_db(db_path: Path, gz_path: Path) -> dict[str, Any]:
    """Stream-compress a database deterministically and hash both artifacts."""
    source = Path(db_path)
    target = Path(gz_path)
    if source.resolve() == target.resolve():
        raise ValueError("db_path and gz_path must be different")
    target.parent.mkdir(parents=True, exist_ok=True)
    db_hash = hashlib.sha256()
    db_size = 0
    with source.open("rb") as src, target.open("wb") as raw_out:
        with gzip.GzipFile(
            filename="",
            mode="wb",
            compresslevel=6,
            fileobj=raw_out,
            mtime=0,
        ) as gz_out:
            while True:
                chunk = src.read(_CHUNK_SIZE)
                if not chunk:
                    break
                db_hash.update(chunk)
                db_size += len(chunk)
                gz_out.write(chunk)

    gz_hash = hashlib.sha256()
    gz_size = 0
    with target.open("rb") as handle:
        while True:
            chunk = handle.read(_CHUNK_SIZE)
            if not chunk:
                break
            gz_hash.update(chunk)
            gz_size += len(chunk)
    return {
        "db_sha256": db_hash.hexdigest(),
        "db_size_bytes": db_size,
        "gz_sha256": gz_hash.hexdigest(),
        "gz_size_bytes": gz_size,
    }
