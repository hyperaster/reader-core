"""Build the Schema v3 English bilingual dictionary (dict_en.db).

Sources: curated ECDICT CSV, Kaikki zhwiktionary English entries, Kaikki
English Wiktionary, and Tatoeba eng-cmn bilingual examples.
"""
from __future__ import annotations

import csv
import json
import re
import sqlite3
import unicodedata
from pathlib import Path
from typing import Any, Iterable, Iterator

from scripts.dict_builder.common import (
    INSERT_ENTRY_SQL,
    INSERT_FORM_SQL,
    INSERT_PHRASE_SQL,
    MAX_EXAMPLES,
    clean_examples,
    clean_text,
    create_indexes,
    dedupe_senses,
    dedupe_strings,
    download_url,
    en_phrase_word_count,
    extract_domain_tag,
    finalize_db,
    iter_kaikki_jsonl,
    kaikki_ipa,
    kaikki_senses,
    load_tatoeba_bilingual,
    make_rich_section,
    merge_senses_into_sections,
    normalize_key,
    normalize_pos,
    open_build_db,
    order_sections,
    parse_ecdict_pos,
    phrase_parts,
    sections_json,
    strip_leading_numbering,
)

EN_SOURCE_URLS: dict[str, str] = {
    "ecdict_csv": "https://github.com/skywind3000/ECDICT/raw/master/ecdict.csv",
    "zhwiki": (
        "https://kaikki.org/zhwiktionary/%E8%8B%B1%E8%AF%AD/"
        "kaikki.org-dictionary-%E8%8B%B1%E8%AF%AD.jsonl.gz"
    ),
    "en_dict": (
        "https://kaikki.org/dictionary/English/"
        "kaikki.org-dictionary-English.jsonl.gz"
    ),
    "tatoeba_eng": (
        "https://downloads.tatoeba.org/exports/per_language/eng/"
        "eng_sentences.tsv.bz2"
    ),
    "tatoeba_cmn": (
        "https://downloads.tatoeba.org/exports/per_language/cmn/"
        "cmn_sentences.tsv.bz2"
    ),
    "tatoeba_links": (
        "https://downloads.tatoeba.org/exports/per_language/eng/"
        "eng-cmn_links.tsv.bz2"
    ),
}
EN_ECDICT_FALLBACK_URL = (
    "https://github.com/skywind3000/ECDICT/raw/master/ecdict.mini.csv"
)
EN_SOURCES_DESC = (
    "ECDICT + Kaikki zhwiktionary + Kaikki English Wiktionary + Tatoeba"
)

_EN_SOURCE_NAMES = {
    "ecdict_csv": "ecdict.csv",
    "zhwiki": "kaikki_zhwiktionary_en.jsonl.gz",
    "en_dict": "kaikki_enwiktionary.jsonl.gz",
    "tatoeba_eng": "eng_sentences.tsv.bz2",
    "tatoeba_cmn": "cmn_sentences.tsv.bz2",
    "tatoeba_links": "eng-cmn_links.tsv.bz2",
}
_EN_SOURCE_LABELS = {
    "zhwiki": "Kaikki zhwiktionary 英语",
    "en_dict": "Kaikki English Wiktionary",
    "tatoeba_eng": "Tatoeba eng 句子",
    "tatoeba_cmn": "Tatoeba cmn 句子",
    "tatoeba_links": "Tatoeba eng-cmn 链接",
}
_EN_DICT_LANG_CODES = {"", "en", "eng"}
_ZH_WIKI_LANG_CODES = {"", "en", "eng"}
_SKIPPED_EN_POS = {
    "soft-redirect",
    "soft_redirect",
    "romanization",
    "character",
    "symbol",
    "punct",
    "punctuation",
}
_NO_PHRASE_POS = {
    "NAME",
    "CHARACTER",
    "CHAR",
    "SYMBOL",
    "PUNCT",
    "ROMANIZATION",
    "SOFT-REDIRECT",
    "SOFT_REDIRECT",
    "SUFFIX",
    "PREFIX",
}
_EXPLICIT_PHRASE_POS = {
    "PHRASE",
    "IDIOM",
    "PROVERB",
    "PREP_PHRASE",
    "EXPRESSION",
}


def download_en_sources(
    work_dir: Path,
) -> tuple[dict[str, Path | None], list[str]]:
    """Download all EN dictionary sources, gracefully skipping optionals."""
    work_dir = Path(work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    result: dict[str, Path | None] = {
        name: None for name in EN_SOURCE_URLS
    }
    warnings: list[str] = []

    csv_path = work_dir / _EN_SOURCE_NAMES["ecdict_csv"]
    fallback_path = work_dir / "ecdict.mini.csv"
    primary_error: Exception | None = None
    try:
        if download_url(EN_SOURCE_URLS["ecdict_csv"], csv_path) is False:
            raise RuntimeError("download_url returned False")
        result["ecdict_csv"] = csv_path
    except Exception as exc:
        primary_error = exc
        try:
            if download_url(EN_ECDICT_FALLBACK_URL, fallback_path) is False:
                raise RuntimeError("download_url returned False")
            result["ecdict_csv"] = fallback_path
        except Exception as fallback_exc:
            raise RuntimeError(
                f"ECDICT 下载失败: {primary_error}; fallback: {fallback_exc}"
            ) from fallback_exc

    for name, label in _EN_SOURCE_LABELS.items():
        dst = work_dir / _EN_SOURCE_NAMES[name]
        try:
            if download_url(EN_SOURCE_URLS[name], dst) is False:
                raise RuntimeError("download_url returned False")
            result[name] = dst
        except Exception as exc:
            warnings.append(f"已跳过 {label}（{exc}）")
    return result, warnings


_EN_INLINE_POS_RE = re.compile(
    r"^(?P<pos>(?:n|v|vt|vi|a|adj|ad|adv|prep|conj|pron|int|interj|"
    r"aux|num|art|det|pl|pref|suf|abbr)\.)(?=\s|[^A-Za-z])",
    flags=re.IGNORECASE,
)
_ECDICT_NEWLINE_RE = re.compile(r"\\+n|\r\n|\r|\n")
_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
_ASCII_TOKEN_RE = re.compile(
    r"[a-z0-9]+(?:['\-][a-z0-9]+)*", flags=re.IGNORECASE
)

_ECDICT_POS_PREFIXES = {
    "n": "NOUN",
    "noun": "NOUN",
    "v": "VERB",
    "vt": "VERB",
    "vi": "VERB",
    "verb": "VERB",
    "a": "ADJ",
    "adj": "ADJ",
    "adjective": "ADJ",
    "ad": "ADV",
    "adv": "ADV",
    "adverb": "ADV",
    "prep": "PREP",
    "preposition": "PREP",
    "conj": "CONJ",
    "conjunction": "CONJ",
    "pron": "PRON",
    "pronoun": "PRON",
    "int": "INTJ",
    "interj": "INTJ",
    "interjection": "INTJ",
    "aux": "AUX",
    "auxiliary": "AUX",
    "num": "NUM",
    "number": "NUM",
    "art": "DET",
    "article": "ART",
    "det": "DET",
    "determiner": "DET",
    "pl": "NOUN",
    "pref": "PREFIX",
    "prefix": "PREFIX",
    "suf": "SUFFIX",
    "suffix": "SUFFIX",
    "abbr": "ABBR",
}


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


def _strip_trailing_punct(value: str) -> str:
    text = str(value or "").strip()
    while text and (
        text[-1].isspace()
        or unicodedata.category(text[-1]).startswith("P")
    ):
        text = text[:-1].rstrip()
    return text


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


def _split_ecdict_lines(value: Any) -> list[str]:
    text = clean_text(value)
    if not text:
        return []
    return [
        clean_text(line)
        for line in _ECDICT_NEWLINE_RE.split(text)
        if clean_text(line)
    ]


def _clean_domain_token(value: Any) -> str:
    text = clean_text(value).strip("[]【】()（）〈〉<> ")
    if not text or len(text) > 12 or re.search(r"[.,;；，。！？!?]", text):
        return ""
    return text


def _extract_domain(text: str) -> tuple[str, str]:
    if not clean_text(text):
        return "", ""
    domain, rest = extract_domain_tag(clean_text(text))
    return _clean_domain_token(domain), clean_text(rest)


def _canonical_prefix_pos(prefix: str) -> str:
    key = clean_text(prefix).strip(".").strip().lower()
    if not key:
        return ""
    normalized = clean_text(normalize_pos(prefix))
    if normalized:
        return normalized
    mapped = _ECDICT_POS_PREFIXES.get(key)
    if mapped:
        return mapped
    return clean_text(normalize_pos(key)) or ""


def _pos_prefix_label(prefix: str) -> str:
    text = clean_text(prefix).lower()
    if not text:
        return ""
    return text if text.endswith(".") else f"{text}."


def _split_gloss_line(raw: str) -> dict[str, Any]:
    text = clean_text(raw)
    prefixes: list[str] = []
    domains: list[str] = []
    for _ in range(4):
        before = text
        numbered = clean_text(strip_leading_numbering(text))
        if numbered:
            text = numbered
        domain, rest = _extract_domain(text)
        if domain:
            domains.append(domain)
        if rest != text:
            text = rest
        if not text:
            break
        match = _EN_INLINE_POS_RE.match(text)
        if match:
            prefixes.append(match.group("pos"))
            text = text[match.end():]
        text = clean_text(text).lstrip(" :：;；,，-–—")
        if not text or text == before:
            break
    canon_prefix = _canonical_prefix_pos(prefixes[-1]) if prefixes else ""
    return {
        "prefixes": prefixes,
        "prefix_pos": canon_prefix,
        "domains": dedupe_strings(domains),
        "gloss": clean_text(text),
    }


def _replace_top_level_commas(text: str) -> str:
    out: list[str] = []
    depth = 0
    index = 0
    opening = "([【（〈"
    closing = ")]】）〉"
    while index < len(text):
        char = text[index]
        if char in opening:
            depth += 1
        elif char in closing:
            depth = max(0, depth - 1)
        if char in ",，" and depth == 0:
            while out and out[-1].isspace():
                out.pop()
            if out and out[-1] not in "；;":
                out.append("；")
            index += 1
            while index < len(text) and text[index].isspace():
                index += 1
            continue
        out.append(char)
        index += 1
    return "".join(out)


def _normalize_ecdict_gloss(text: str, *, chinese: bool) -> str:
    value = clean_text(text)
    value = re.sub(r"\s+", " ", value)
    if chinese and _CJK_RE.search(value):
        value = _replace_top_level_commas(value)
        value = re.sub(r"；{2,}", "；", value)
        value = value.strip(" ;；,，")
    else:
        value = value.strip(" ;；,，:")
    return clean_text(value)


def _ecdict_senses(
    parts: list[dict[str, Any]], *, chinese: bool, multi_pos: bool
) -> list[dict[str, Any]]:
    senses: list[dict[str, Any]] = []
    for part in parts:
        gloss = _normalize_ecdict_gloss(part["gloss"], chinese=chinese)
        if not gloss:
            continue
        domain_parts: list[str] = []
        if multi_pos and part["prefixes"]:
            label = _pos_prefix_label(part["prefixes"][-1])
            if label:
                domain_parts.append(label)
        domain_parts.extend(part["domains"])
        domain = " · ".join(dedupe_strings(domain_parts))
        senses.append({
            "domain": domain,
            "gloss": gloss,
            "examples": [],
        })
    return dedupe_senses(senses)


def parse_ecdict_row(row: dict[str, Any]) -> dict[str, Any] | None:
    if not isinstance(row, dict):
        return None
    headword = clean_text(row.get("word"))
    if not headword or len(headword) > 80:
        return None
    translation = clean_text(row.get("translation"))
    definition = clean_text(row.get("definition"))
    if not translation and not definition:
        return None
    normalized = normalize_key(headword, "en")
    if not normalized:
        return None

    zh_parts = [
        _split_gloss_line(line)
        for line in _split_ecdict_lines(translation)
    ]
    en_parts = [
        _split_gloss_line(line)
        for line in _split_ecdict_lines(definition)
    ]
    inferred: list[str] = []
    inferred_labels: list[str] = []
    for part in [*zh_parts, *en_parts]:
        position = part["prefix_pos"]
        if position and position not in inferred:
            inferred.append(position)
        for prefix in part["prefixes"]:
            label = _pos_prefix_label(prefix)
            if label and label not in inferred_labels:
                inferred_labels.append(label)

    raw_pos = clean_text(row.get("pos"))
    normalized_pos = clean_text(parse_ecdict_pos(row.get("pos"), headword))
    if not raw_pos and inferred:
        normalized_pos = " · ".join(inferred[:2])
    elif raw_pos and not normalized_pos:
        normalized_pos = clean_text(normalize_pos(raw_pos, headword))
    multi_pos = (
        " · " in normalized_pos
        or len(inferred) >= 2
        or len(inferred_labels) >= 2
    )

    zh_senses = _ecdict_senses(
        zh_parts, chinese=True, multi_pos=multi_pos
    )
    en_senses = _ecdict_senses(
        en_parts, chinese=False, multi_pos=multi_pos
    )
    sections: list[dict[str, Any]] = []
    for label, senses in (
        ("英中释义", zh_senses),
        ("英英释义", en_senses),
    ):
        section = make_rich_section(label, normalized_pos, senses)
        if section:
            sections.append(section)
    if not sections:
        return None
    sections = order_sections(sections, "en")

    return {
        "headword": headword,
        "normalized": normalized,
        "reading": clean_text(row.get("phonetic")),
        "pos": normalized_pos,
        "sections": sections,
        "freq": _ecdict_freq(row.get("bnc"), row.get("frq")),
        "is_phrase": 1 if en_phrase_word_count(headword) >= 2 else 0,
        "forms": _parse_ecdict_exchange(headword, row.get("exchange")),
    }


def _record_pos(record: dict[str, Any]) -> str:
    return clean_text(record.get("pos")) or clean_text(
        record.get("pos_title")
    )


def _is_english_record(record: dict[str, Any]) -> bool:
    code = clean_text(record.get("lang_code")).lower()
    return code in _EN_DICT_LANG_CODES


def _is_zhwiki_en_record(record: dict[str, Any]) -> bool:
    code = clean_text(record.get("lang_code")).lower()
    return code in _ZH_WIKI_LANG_CODES


def _is_skipped_pos(raw_pos: str) -> bool:
    key = clean_text(raw_pos).lower().replace(" ", "_")
    if key in _SKIPPED_EN_POS:
        return True
    tokens = {
        token.strip()
        for token in normalize_pos(raw_pos).split(" · ")
        if token.strip()
    }
    return bool(tokens & {"SYMBOL", "CHAR"})


def _combine_positions(values: Iterable[Any]) -> str:
    out: list[str] = []
    for value in values:
        item = clean_text(value)
        if item and item not in out:
            out.append(item)
    return " · ".join(out[:2])


def _is_genuine_phrase(headword: str, pos: str) -> bool:
    normalized = normalize_key(headword, "en")
    if not normalized:
        return False
    pos_key = clean_text(pos).upper()
    if pos_key in _NO_PHRASE_POS:
        return False
    if en_phrase_word_count(headword) >= 2:
        return True
    return pos_key in _EXPLICIT_PHRASE_POS and len(normalized) >= 3


def _iter_zhwiki(source: Iterable[dict[str, Any]]):
    for record in source:
        if not isinstance(record, dict):
            continue
        if not _is_zhwiki_en_record(record):
            continue
        headword = clean_text(record.get("word"))
        if not headword or len(headword) > 80:
            continue
        raw_pos = _record_pos(record)
        if _is_skipped_pos(raw_pos):
            continue
        normalized = normalize_key(headword, "en")
        if not normalized:
            continue
        pos = clean_text(normalize_pos(raw_pos, headword))
        senses = kaikki_senses(record, split_combined=True)
        if not senses:
            continue
        yield {
            "headword": headword,
            "normalized": normalized,
            "reading": kaikki_ipa(record),
            "pos": pos,
            "senses": senses,
            "is_phrase": _is_genuine_phrase(headword, pos),
        }


def _group_zhwiki(records: Iterable[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    groups: dict[str, list[dict[str, Any]]] = {}
    for item in _iter_zhwiki(records):
        groups.setdefault(item["normalized"], []).append(item)
    return groups


def _decode_sections(raw: Any) -> list[dict[str, Any]]:
    if isinstance(raw, list):
        data = raw
    else:
        try:
            data = json.loads(str(raw or "[]"))
        except (TypeError, ValueError, json.JSONDecodeError):
            return []
    if not isinstance(data, list):
        return []
    sections: list[dict[str, Any]] = []
    for raw_section in data:
        if not isinstance(raw_section, dict):
            continue
        items: list[dict[str, Any]] = []
        for raw_item in raw_section.get("items") or []:
            if isinstance(raw_item, dict):
                item = dict(raw_item)
                item["gloss"] = clean_text(item.get("gloss"))
                examples = item.get("examples")
                item["examples"] = examples if isinstance(examples, list) else []
                if item["gloss"] or item["examples"]:
                    items.append(item)
            elif isinstance(raw_item, str):
                gloss = clean_text(raw_item)
                if gloss:
                    items.append({"gloss": gloss, "examples": []})
        if not items:
            continue
        section = dict(raw_section)
        section["label"] = clean_text(section.get("label"))
        section["pos"] = clean_text(section.get("pos"))
        section["items"] = items
        sections.append(section)
    return sections


def _merge_zhwiki_groups(
    sections: list[dict[str, Any]], groups: list[dict[str, Any]]
) -> None:
    for group in groups:
        merge_senses_into_sections(
            sections,
            "英中释义",
            group["pos"],
            group["senses"],
            append_without_examples=True,
        )


def _build_en_base(
    conn: sqlite3.Connection,
    source: Iterable[dict[str, Any]],
    zh_groups: dict[str, list[dict[str, Any]]],
) -> set[str]:
    entry_batch: list[tuple[Any, ...]] = []
    form_batch: list[tuple[str, str]] = []
    phrase_batch: list[tuple[Any, ...]] = []
    phrase_seen: set[str] = set()
    consumed: set[str] = set()

    def flush() -> None:
        if entry_batch:
            conn.executemany(INSERT_ENTRY_SQL, entry_batch)
            entry_batch.clear()
        if form_batch:
            conn.executemany(INSERT_FORM_SQL, form_batch)
            form_batch.clear()
        if phrase_batch:
            conn.executemany(INSERT_PHRASE_SQL, phrase_batch)
            phrase_batch.clear()

    def queue_phrase(headword: str, normalized: str, flag: Any) -> None:
        if not flag or not normalized or normalized in phrase_seen:
            return
        phrase_seen.add(normalized)
        phrase_batch.append(phrase_parts(headword, normalized, "en"))

    def add_row(
        *,
        headword: str,
        normalized: str,
        reading: str,
        pos: str,
        source_name: str,
        sections: list[dict[str, Any]],
        freq: int,
        is_phrase: int,
    ) -> None:
        sections = order_sections(sections, "en")
        entry_batch.append((
            headword,
            normalized,
            reading,
            "",
            pos,
            source_name,
            sections_json(sections),
            freq,
            is_phrase,
        ))
        queue_phrase(headword, normalized, is_phrase)
        if len(entry_batch) >= 2000 or len(phrase_batch) >= 2000:
            flush()

    for raw_row in source:
        if not isinstance(raw_row, dict):
            continue
        parsed = parse_ecdict_row(raw_row)
        if parsed is None:
            continue
        normalized = parsed["normalized"]
        consumed.add(normalized)
        sections = parsed["sections"]
        reading = parsed["reading"]
        pos = parsed["pos"]
        is_phrase = parsed["is_phrase"]
        groups = zh_groups.get(normalized)
        if groups:
            _merge_zhwiki_groups(sections, groups)
            if not reading:
                reading = next(
                    (g["reading"] for g in groups if g.get("reading")), ""
                )
            if not pos:
                pos = _combine_positions(g.get("pos") for g in groups)
                if pos:
                    for section in sections:
                        if not clean_text(section.get("pos")):
                            section["pos"] = pos
            if any(g.get("is_phrase") for g in groups):
                is_phrase = 1
        add_row(
            headword=parsed["headword"],
            normalized=normalized,
            reading=reading,
            pos=pos,
            source_name="ECDICT",
            sections=sections,
            freq=parsed["freq"],
            is_phrase=is_phrase,
        )
        for form, lemma in parsed["forms"]:
            norm_form = normalize_key(form, "en")
            if norm_form and norm_form != normalize_key(lemma, "en"):
                form_batch.append((norm_form, clean_text(lemma)))
        if len(form_batch) >= 4000:
            flush()

    for normalized, groups in zh_groups.items():
        if normalized in consumed or not groups:
            continue
        headword = groups[0]["headword"]
        pos = _combine_positions(g.get("pos") for g in groups)
        reading = next(
            (g["reading"] for g in groups if g.get("reading")), ""
        )
        sections: list[dict[str, Any]] = []
        _merge_zhwiki_groups(sections, groups)
        if not sections:
            continue
        is_phrase = int(
            any(g.get("is_phrase") for g in groups)
            or _is_genuine_phrase(headword, pos)
        )
        add_row(
            headword=headword,
            normalized=normalized,
            reading=reading,
            pos=pos,
            source_name="Kaikki zhwiktionary",
            sections=sections,
            freq=0,
            is_phrase=is_phrase,
        )
    flush()
    return phrase_seen


def _section_has_items(
    sections: list[dict[str, Any]], label: str
) -> bool:
    return any(
        clean_text(section.get("label")) == label and section.get("items")
        for section in sections
    )


def _ensure_phrase_row(
    conn: sqlite3.Connection,
    headword: str,
    normalized: str,
    phrase_seen: set[str],
) -> None:
    if not normalized or normalized in phrase_seen:
        return
    phrase_seen.add(normalized)
    conn.execute(
        INSERT_PHRASE_SQL, phrase_parts(headword, normalized, "en")
    )


def _enrich_existing_en_row(
    conn: sqlite3.Connection,
    row: sqlite3.Row,
    *,
    pos: str,
    senses: list[dict[str, Any]],
    ipa: str,
    phrase_like: bool,
) -> None:
    sections = _decode_sections(row["sections_json"])
    has_en_section = _section_has_items(sections, "英英释义")
    merge_senses = senses if has_en_section else senses[:5]
    merged = merge_senses_into_sections(
        sections,
        "英英释义",
        clean_text(row["pos"]) or pos,
        merge_senses,
        append_without_examples=not has_en_section,
    )
    assignments: list[str] = []
    values: list[Any] = []
    if not clean_text(row["pos"]) and pos:
        for section in sections:
            if not clean_text(section.get("pos")):
                section["pos"] = pos
                merged = True
    if merged:
        sections = order_sections(sections, "en")
        assignments.append("sections_json = ?")
        values.append(sections_json(sections))
    if not clean_text(row["reading"]) and ipa:
        assignments.append("reading = ?")
        values.append(ipa)
    if not clean_text(row["pos"]) and pos:
        assignments.append("pos = ?")
        values.append(pos)
    if phrase_like and not int(row["is_phrase"] or 0):
        assignments.append("is_phrase = ?")
        values.append(1)
    if not assignments:
        return
    values.append(int(row["id"]))
    conn.execute(
        f"UPDATE entries SET {', '.join(assignments)} WHERE id = ?",
        tuple(values),
    )


def _stream_en_dict(
    conn: sqlite3.Connection,
    source: Iterable[dict[str, Any]],
    phrase_seen: set[str],
) -> None:
    processed = 0
    try:
        for record in source:
            processed += 1
            if processed % 20000 == 0:
                conn.commit()
            if not isinstance(record, dict) or not _is_english_record(record):
                continue
            headword = clean_text(record.get("word"))
            if not headword or len(headword) > 80:
                continue
            raw_pos = _record_pos(record)
            if _is_skipped_pos(raw_pos):
                continue
            normalized = normalize_key(headword, "en")
            if not normalized:
                continue
            pos = clean_text(normalize_pos(raw_pos, headword))
            senses = kaikki_senses(record)
            if not senses:
                continue
            ipa = kaikki_ipa(record)
            phrase_like = _is_genuine_phrase(headword, pos)
            rows = list(conn.execute(
                "SELECT id, reading, pos, sections_json, is_phrase "
                "FROM entries WHERE normalized = ? ORDER BY id ASC LIMIT 4",
                (normalized,),
            ))
            if rows:
                for row in rows:
                    _enrich_existing_en_row(
                        conn,
                        row,
                        pos=pos,
                        senses=senses,
                        ipa=ipa,
                        phrase_like=phrase_like,
                    )
                if phrase_like:
                    _ensure_phrase_row(
                        conn, headword, normalized, phrase_seen
                    )
                continue
            if not phrase_like:
                continue
            section = make_rich_section(
                "英英释义", pos, senses[:5]
            )
            if not section:
                continue
            sections = order_sections([section], "en")
            conn.execute(INSERT_ENTRY_SQL, (
                headword,
                normalized,
                ipa,
                "",
                pos,
                "Kaikki English Wiktionary",
                sections_json(sections),
                0,
                1,
            ))
            _ensure_phrase_row(conn, headword, normalized, phrase_seen)
    finally:
        conn.commit()


def _tatoeba_tokens(text: str) -> list[str]:
    tokens: list[str] = []
    for match in _ASCII_TOKEN_RE.finditer(text):
        token = normalize_key(match.group(0), "en")
        if token:
            tokens.append(token)
    return tokens


def _build_tatoeba_index(
    pairs: Iterable[tuple[str, str]]
) -> dict[str, list[tuple[str, str]]]:
    index: dict[str, list[tuple[str, str]]] = {}
    seen: set[tuple[str, str]] = set()
    for raw_pair in pairs:
        if not isinstance(raw_pair, (tuple, list)) or len(raw_pair) < 2:
            continue
        eng = clean_text(raw_pair[0])
        cmn = clean_text(raw_pair[1])
        if not eng or not cmn or not (10 <= len(eng) <= 120):
            continue
        pair = (eng, cmn)
        if pair in seen:
            continue
        seen.add(pair)
        tokens = _tatoeba_tokens(eng)
        if not tokens:
            continue
        keys = set(tokens)
        keys.update(
            f"{tokens[idx]} {tokens[idx + 1]}"
            for idx in range(len(tokens) - 1)
        )
        for key in keys:
            bucket = index.get(key)
            if bucket is None:
                index[key] = [pair]
            elif len(bucket) < 4 and pair not in bucket:
                bucket.append(pair)
    return index


def _tatoeba_examples_for(
    index: dict[str, list[tuple[str, str]]], normalized: str
) -> list[dict[str, str]]:
    parts = normalized.split()
    if len(parts) not in (1, 2):
        return []
    candidates = index.get(normalized)
    if not candidates:
        return []
    limit = min(2, MAX_EXAMPLES)
    ordered = sorted(candidates, key=lambda pair: len(pair[0]))
    raw = [
        {"text": eng, "reading": "", "translation": cmn}
        for eng, cmn in ordered
    ]
    return clean_examples(raw)[:limit]


def _backfill_tatoeba_examples(
    conn: sqlite3.Connection,
    index: dict[str, list[tuple[str, str]]],
) -> None:
    queries = (
        "SELECT id, normalized, sections_json FROM entries "
        "WHERE COALESCE(is_phrase, 0) = 1 OR COALESCE(freq, 0) > 0 "
        "ORDER BY COALESCE(is_phrase, 0) DESC, COALESCE(freq, 0) DESC, id ASC",
        "SELECT id, normalized, sections_json FROM entries "
        "WHERE COALESCE(is_phrase, 0) = 0 AND COALESCE(freq, 0) <= 0 "
        "ORDER BY id ASC",
    )
    scanned = 0
    for query in queries:
        for row in conn.execute(query):
            scanned += 1
            if scanned % 5000 == 0:
                conn.commit()
            normalized = clean_text(row["normalized"])
            if len(normalized.split()) not in (1, 2):
                continue
            examples = _tatoeba_examples_for(index, normalized)
            if not examples:
                continue
            sections = _decode_sections(row["sections_json"])
            target = next(
                (
                    section
                    for section in sections
                    if clean_text(section.get("label")) == "英中释义"
                    and section.get("items")
                ),
                None,
            )
            if target is None:
                continue
            items = target["items"]
            if any(item.get("examples") for item in items):
                continue
            first = items[0]
            first["examples"] = examples
            sections = order_sections(sections, "en")
            conn.execute(
                "UPDATE entries SET sections_json = ? WHERE id = ?",
                (sections_json(sections), int(row["id"])),
            )
    conn.commit()


def _iter_ecdict_csv(path: Path) -> Iterator[dict[str, Any]]:
    with Path(path).open(
        "r", encoding="utf-8-sig", errors="replace", newline=""
    ) as handle:
        reader = csv.DictReader(handle)
        for row in reader:
            if isinstance(row, dict):
                yield row


def _count_example_entries(conn: sqlite3.Connection) -> int:
    rows = conn.execute(
        "SELECT sections_json FROM entries WHERE "
        "instr(sections_json, '\"examples\":[{') > 0 OR "
        "instr(sections_json, '\"examples\": [{') > 0"
    )
    total = 0
    for (raw,) in rows:
        sections = _decode_sections(raw)
        if any(
            isinstance(example, dict)
            and clean_text(example.get("text"))
            for section in sections
            for item in section.get("items") or []
            for example in item.get("examples") or []
        ):
            total += 1
    return total


def _warn(warnings: list[str], message: str) -> None:
    warnings.append(message)


def build_en_database(
    db_path: Path,
    *,
    rows: Iterable[dict[str, Any]] | None = None,
    csv_path: Path | None = None,
    zhwiki_records: Iterable[dict[str, Any]] | None = None,
    zhwiki_path: Path | None = None,
    en_records: Iterable[dict[str, Any]] | None = None,
    en_path: Path | None = None,
    tatoeba_pairs: Iterable[tuple[str, str]] | None = None,
    tatoeba_eng_path: Path | None = None,
    tatoeba_cmn_path: Path | None = None,
    tatoeba_links_path: Path | None = None,
    warnings: list[str] | None = None,
) -> dict[str, int]:
    """Build dict_en.db from ECDICT, Kaikki, and Tatoeba sources."""
    warn_list = warnings if warnings is not None else []
    conn = open_build_db(Path(db_path))
    conn.row_factory = sqlite3.Row
    try:
        zh_groups: dict[str, list[dict[str, Any]]] = {}
        if zhwiki_records is not None or zhwiki_path is not None:
            try:
                zh_source = (
                    zhwiki_records
                    if zhwiki_records is not None
                    else iter_kaikki_jsonl(Path(zhwiki_path))  # type: ignore[arg-type]
                )
                zh_groups = _group_zhwiki(zh_source)
            except Exception as exc:
                _warn(
                    warn_list,
                    f"已跳过 Kaikki zhwiktionary 英语（{exc}）",
                )
                conn.commit()

        if rows is not None:
            ecdict_source: Iterable[dict[str, Any]] = rows
        elif csv_path is not None:
            ecdict_source = _iter_ecdict_csv(Path(csv_path))
        else:
            ecdict_source = ()
        phrase_seen = _build_en_base(conn, ecdict_source, zh_groups)
        zh_groups.clear()
        conn.commit()

        create_indexes(conn)
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_entries_norm "
            "ON entries(normalized)"
        )
        conn.commit()

        if en_records is not None or en_path is not None:
            try:
                en_source = (
                    en_records
                    if en_records is not None
                    else iter_kaikki_jsonl(Path(en_path))  # type: ignore[arg-type]
                )
                _stream_en_dict(conn, en_source, phrase_seen)
            except Exception as exc:
                _warn(
                    warn_list,
                    f"已跳过 Kaikki English Wiktionary（{exc}）",
                )
                conn.commit()

        pair_source: Iterable[tuple[str, str]] | None = None
        if tatoeba_pairs is not None:
            pair_source = tatoeba_pairs
        elif (
            tatoeba_eng_path is not None
            and tatoeba_cmn_path is not None
            and tatoeba_links_path is not None
        ):
            try:
                pair_source = load_tatoeba_bilingual(
                    Path(tatoeba_eng_path),
                    Path(tatoeba_cmn_path),
                    Path(tatoeba_links_path),
                )
            except Exception as exc:
                _warn(warn_list, f"已跳过 Tatoeba 双语例句（{exc}）")
        if pair_source is not None:
            try:
                tatoeba_index = _build_tatoeba_index(pair_source)
                pair_source = None
                if tatoeba_index:
                    _backfill_tatoeba_examples(conn, tatoeba_index)
            except Exception as exc:
                _warn(warn_list, f"已跳过 Tatoeba 双语例句（{exc}）")
                conn.commit()

        conn.commit()
        entry_count = int(
            conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0]
        )
        phrase_count = int(
            conn.execute("SELECT COUNT(*) FROM phrases").fetchone()[0]
        )
        example_entries = _count_example_entries(conn)
        finalize_db(
            conn,
            "en",
            entry_count,
            EN_SOURCES_DESC,
            phrase_count,
            example_entries=example_entries,
            warnings=warn_list,
        )
        return {
            "entry_count": entry_count,
            "phrase_count": phrase_count,
            "example_entries": example_entries,
        }
    finally:
        conn.close()
