"""Quality gate for Schema v4 offline SQLite dictionaries.

The verifier scans every entry: local SQLite scans are cheap and a partial
check is not strong enough for a published dictionary artifact.
"""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
from pathlib import Path
from typing import Any, Iterator

from scripts.dict_builder.common import (
    DIRECTIONS_BY_LANG,
    LANGS,
    SECTION_ORDER,
    SCHEMA_VERSION,
)

REQUIRED_TABLES = frozenset({"meta", "entries", "forms", "phrases"})
REQUIRED_ENTRY_COLUMNS = frozenset({
    "id",
    "headword",
    "normalized",
    "reading",
    "pitch",
    "pos",
    "source_name",
    "sections_json",
    "freq",
    "is_phrase",
    "readings_json",
    "ipa_uk",
    "ipa_us",
    "ipa_same",
})
REQUIRED_INDEXES = frozenset({
    "idx_entries_headword",
    "idx_entries_norm",
    "idx_entries_reading",
    "idx_forms_form",
    "idx_phrases_first",
    "idx_phrases_norm",
})
BARE_NUMBER_GLOSS_RE = re.compile(r"[\d⒈-⒛①-⑳.\s]+")
ECDICT_RATIO_RE = re.compile(r"\b[a-z]:\d+", re.IGNORECASE)
JA_WALL_RE = re.compile(r"【[^】\r\n]+】\s*\r?\n\s*[1１][.．]")
CITATION_RE = re.compile(r"《[^》]+》")
BOGUS_EXAMPLES = frozenset({"无", "暂无"})
JA_BOGUS_DAILY_GLOSS = "まちがいの漢字表記。"
ZH_JA_SECTION = "中日释义"
ZH_EN_SECTION = "中英释义"
JA_JA_SECTION = "日日释义"
JA_EN_SECTION = "日英释义"
EN_ZH_SECTION = "英中释义"
EN_EN_SECTION = "英英释义"
EN_JA_SECTION = "英日释义"


def _expect(condition: Any, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def _clean(value: Any) -> str:
    return str(value or "").strip()


def _is_bogus_example_text(value: Any) -> bool:
    key = _clean(value).casefold()
    if not key:
        return False
    base = key.rstrip(".。!?！？")
    return key in BOGUS_EXAMPLES or base in BOGUS_EXAMPLES


def _is_clean_example_text(value: Any) -> bool:
    """Accept cleaned ``～`` collocation examples without raw split junk."""
    text = _clean(value)
    if not text:
        return False
    if text[0] in "。；;，,、":
        return False
    return "。～" not in text and "；～" not in text


def _pos_tokens(pos: Any) -> set[str]:
    text = _clean(pos).upper()
    if not text:
        return set()
    return {
        token.strip()
        for token in re.split(r"\s*(?:·|•|\||/|,|，)\s*", text)
        if token.strip()
    }


def _decode_readings(
    raw: Any, *, entry_id: Any, headword: str
) -> tuple[list[dict[str, Any]], str | None]:
    if raw is None or not str(raw).strip():
        return [], f"id={entry_id} headword={headword!r} empty readings_json"
    try:
        items = json.loads(str(raw))
    except (TypeError, ValueError, json.JSONDecodeError) as exc:
        return [], f"id={entry_id} headword={headword!r} invalid JSON: {exc}"
    if not isinstance(items, list):
        return [], f"id={entry_id} headword={headword!r} readings_json not list"
    for item in items:
        if not isinstance(item, dict):
            return [], f"id={entry_id} headword={headword!r} reading item not dict"
        if not isinstance(item.get("reading"), str) or not item["reading"].strip():
            return [], f"id={entry_id} headword={headword!r} reading item missing reading"
        for list_key in ("pitch", "tags", "senses_hint"):
            val = item.get(list_key)
            if val is not None and not isinstance(val, list):
                return [], (
                    f"id={entry_id} headword={headword!r} "
                    f"reading.{list_key} must be a list"
                )
    return items, None


def _decode_sections(raw: Any, *, entry_id: Any, headword: str) -> list[dict[str, Any]]:
    try:
        sections = json.loads(str(raw or ""))
    except (TypeError, ValueError, json.JSONDecodeError) as exc:
        raise AssertionError(
            f"entry {entry_id} ({headword!r}) has invalid sections_json: {exc}"
        ) from exc
    _expect(
        isinstance(sections, list)
        and all(isinstance(section, dict) for section in sections),
        f"entry {entry_id} ({headword!r}) sections_json must be a list of objects",
    )
    return sections


def _raw_items(section: dict[str, Any]) -> list[Any]:
    items = section.get("items")
    if items is None:
        items = section.get("senses")
    if items is None:
        return []
    _expect(isinstance(items, list), "section items must be a list")
    return items


def _raw_examples(item: Any) -> list[Any]:
    if not isinstance(item, dict):
        return []
    examples = item.get("examples")
    if examples is None:
        return []
    if isinstance(examples, dict):
        return [examples]
    _expect(isinstance(examples, list), "item examples must be a list")
    return examples


def _item_gloss(item: Any) -> str:
    if isinstance(item, str):
        return item.strip()
    if not isinstance(item, dict):
        return ""
    return _clean(item.get("gloss") or item.get("definition"))


def _example_text(example: Any) -> str:
    if isinstance(example, str):
        return example.strip()
    if not isinstance(example, dict):
        return ""
    return _clean(example.get("text") or example.get("example"))


def _example_translation(example: Any) -> str:
    if not isinstance(example, dict):
        return ""
    return _clean(example.get("translation"))


def _section_glosses(section: dict[str, Any]) -> list[str]:
    return [
        gloss for item in _raw_items(section)
        if (gloss := _item_gloss(item))
    ]


def _section_examples(section: dict[str, Any]) -> Iterator[Any]:
    for item in _raw_items(section):
        yield from _raw_examples(item)


def _entry_examples(sections: list[dict[str, Any]]) -> list[Any]:
    out: list[Any] = []
    for section in sections:
        out.extend(
            example
            for example in _section_examples(section)
            if _example_text(example)
        )
    return out


def _find_section(
    sections: list[dict[str, Any]], label: str
) -> dict[str, Any] | None:
    for section in sections:
        if _clean(section.get("label")) == label:
            return section
    return None


def _require_section(
    sections: list[dict[str, Any]], label: str, sample: str
) -> dict[str, Any]:
    section = _find_section(sections, label)
    _expect(section is not None, f"{sample} is missing section {label!r}")
    assert section is not None
    return section


def _check_schema_and_meta(
    conn: sqlite3.Connection, lang: str
) -> tuple[dict[str, str], int]:
    tables = {
        str(row[0])
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
        )
    }
    missing_tables = sorted(REQUIRED_TABLES - tables)
    _expect(
        not missing_tables,
        f"{lang} dictionary is missing required tables: {missing_tables}",
    )

    entry_cols = {
        str(row[1])
        for row in conn.execute("PRAGMA table_info(entries)")
    }
    missing_cols = sorted(REQUIRED_ENTRY_COLUMNS - entry_cols)
    _expect(
        not missing_cols,
        f"{lang} entries table is missing Schema v4 columns: {missing_cols}",
    )

    indexes = {
        str(row[0])
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'index'"
        )
    }
    missing_indexes = sorted(REQUIRED_INDEXES - indexes)
    _expect(
        not missing_indexes,
        f"{lang} dictionary is missing required indexes: {missing_indexes}",
    )

    meta = {
        str(row[0]): str(row[1])
        for row in conn.execute("SELECT key, value FROM meta")
    }
    expected_schema = str(SCHEMA_VERSION)
    _expect(
        meta.get("schema_version") == expected_schema,
        f"{lang} meta.schema_version is {meta.get('schema_version')!r}, "
        f"expected {expected_schema!r}",
    )
    _expect(
        meta.get("lang") == lang,
        f"meta.lang is {meta.get('lang')!r}, expected {lang!r}",
    )
    for meta_list_key in ("directions_json", "features_json"):
        raw_val = meta.get(meta_list_key)
        _expect(
            bool(raw_val),
            f"{lang} meta.{meta_list_key} is missing",
        )
        try:
            parsed_list = json.loads(str(raw_val))
        except (TypeError, ValueError, json.JSONDecodeError) as exc:
            raise AssertionError(
                f"{lang} meta.{meta_list_key} is invalid JSON: {exc}"
            ) from exc
        _expect(
            isinstance(parsed_list, list)
            and all(isinstance(item, str) for item in parsed_list),
            f"{lang} meta.{meta_list_key} must be a JSON list of strings",
        )
        if meta_list_key == "directions_json":
            expected_dirs = list(DIRECTIONS_BY_LANG.get(lang, ()))
            _expect(
                all(d in parsed_list for d in expected_dirs),
                f"{lang} meta.directions_json={parsed_list!r} missing {expected_dirs!r}",
            )
    try:
        meta_entry_count = int(meta.get("entry_count", "0"))
    except (TypeError, ValueError):
        meta_entry_count = 0
    _expect(
        meta_entry_count > 0,
        f"{lang} meta.entry_count must be a positive integer, "
        f"got {meta.get('entry_count')!r}",
    )

    actual_phrases = int(conn.execute("SELECT COUNT(*) FROM phrases").fetchone()[0])
    return meta, actual_phrases


def _validate_all_entries(
    conn: sqlite3.Connection,
    lang: str,
) -> tuple[int, int, dict[str, Any]]:
    try:
        order = [str(label) for label in SECTION_ORDER[lang]]
    except (KeyError, TypeError) as exc:
        raise AssertionError(
            f"SECTION_ORDER has no usable section list for {lang!r}"
        ) from exc
    order_index = {label: index for index, label in enumerate(order)}
    _expect(bool(order), f"SECTION_ORDER[{lang!r}] is empty")

    samples: dict[str, list[str]] = {
        "unknown_pos": [],
        "char_pos": [],
        "ecdict_ratio_pos": [],
        "ja_english_section": [],
        "bare_number_gloss": [],
        "bogus_example": [],
        "ja_wall": [],
        "section_order": [],
        "invalid_readings_json": [],
        "invalid_ipa_same": [],
    }

    def add(key: str, detail: str) -> None:
        if len(samples[key]) < 5:
            samples[key].append(detail)

    entry_count = 0
    example_entries = 0
    section_counts: dict[str, int] = {label: 0 for label in order}

    rows = conn.execute(
        "SELECT id, headword, pos, sections_json, readings_json, "
        "ipa_uk, ipa_us, ipa_same FROM entries ORDER BY id"
    )
    for row in rows:
        entry_count += 1
        entry_id = row[0]
        headword = _clean(row[1])
        pos = _clean(row[2])
        label = f"id={entry_id} headword={headword!r}"
        tokens = _pos_tokens(pos)

        _, reading_err = _decode_readings(
            row[4], entry_id=entry_id, headword=headword
        )
        if reading_err:
            add("invalid_readings_json", reading_err)

        ipa_uk = _clean(row[5])
        ipa_us = _clean(row[6])
        ipa_same = int(row[7] or 0)
        if ipa_same not in (0, 1):
            add("invalid_ipa_same", f"{label} ipa_same={ipa_same!r}")
        elif ipa_same == 1 and (not ipa_uk or ipa_uk != ipa_us):
            add(
                "invalid_ipa_same",
                f"{label} ipa_same=1 with uk={ipa_uk!r} us={ipa_us!r}",
            )
        elif ipa_same == 0 and ipa_uk and ipa_us and ipa_uk == ipa_us:
            add(
                "invalid_ipa_same",
                f"{label} ipa_same=0 but uk==us=={ipa_uk!r}",
            )

        if "UNKNOWN" in tokens:
            add("unknown_pos", f"{label} pos={pos!r}")
        if len(headword) > 1 and tokens & {"CHAR", "CHARACTER"}:
            add("char_pos", f"{label} pos={pos!r}")
        if ECDICT_RATIO_RE.search(pos):
            add("ecdict_ratio_pos", f"{label} pos={pos!r}")

        sections = _decode_sections(
            row[3], entry_id=entry_id, headword=headword
        )
        last_order = -1
        entry_has_example = False
        for section in sections:
            section_label = _clean(section.get("label"))
            if section_label not in order_index:
                add(
                    "section_order",
                    f"{label} has unknown/out-of-order label {section_label!r}",
                )
            else:
                current_order = order_index[section_label]
                if current_order <= last_order:
                    add(
                        "section_order",
                        f"{label} repeats or misorders label {section_label!r}",
                    )
                else:
                    last_order = current_order
                section_counts[section_label] += 1

            if lang == "ja" and section_label == "英英释义":
                add("ja_english_section", label)

            is_ja_zh = lang == "ja" and section_label == ZH_JA_SECTION
            for item in _raw_items(section):
                gloss = _item_gloss(item)
                if gloss and BARE_NUMBER_GLOSS_RE.fullmatch(gloss):
                    add("bare_number_gloss", f"{label} gloss={gloss!r}")
                if is_ja_zh and JA_WALL_RE.search(gloss):
                    add("ja_wall", f"{label} gloss={gloss[:120]!r}")
                for example in _raw_examples(item):
                    text = _example_text(example)
                    translation = _example_translation(example)
                    if text:
                        entry_has_example = True
                    if _is_bogus_example_text(text):
                        add("bogus_example", f"{label} text={text!r}")
                    if is_ja_zh and (
                        JA_WALL_RE.search(text)
                        or JA_WALL_RE.search(translation)
                    ):
                        add(
                            "ja_wall",
                            f"{label} example text={text[:120]!r}",
                        )

        if entry_has_example:
            example_entries += 1

    for key, found in samples.items():
        _expect(
            not found,
            f"{lang} full-scan invariant failed ({key}): "
            + "; ".join(found),
        )
    return entry_count, example_entries, section_counts


def _find_entry(
    conn: sqlite3.Connection,
    headword: str,
    *,
    require_phrase: int | None = None,
) -> sqlite3.Row:
    rows = list(conn.execute(
        "SELECT id, headword, reading, pitch, pos, sections_json, is_phrase, "
        "readings_json, ipa_uk, ipa_us, ipa_same FROM entries "
        "WHERE headword = ? COLLATE NOCASE ORDER BY id",
        (headword,),
    ))
    if require_phrase is not None:
        rows = [
            row for row in rows
            if int(row["is_phrase"] or 0) == require_phrase
        ]
    _expect(
        rows,
        f"strict sample entry {headword!r}"
        + (f" with is_phrase={require_phrase}" if require_phrase is not None else "")
        + " is missing",
    )
    # Prefer the richest row if a source produced multiple same-headword rows.
    return max(rows, key=lambda row: len(str(row["sections_json"] or "")))


def _sections_for_row(row: sqlite3.Row) -> list[dict[str, Any]]:
    return _decode_sections(
        row["sections_json"],
        entry_id=row["id"],
        headword=str(row["headword"]),
    )


def _section_has_content(section: dict[str, Any]) -> bool:
    return bool(
        _section_glosses(section)
        or any(_example_text(example) for example in _section_examples(section))
    )


def _entry_has_content(sections: list[dict[str, Any]]) -> bool:
    return any(_section_has_content(section) for section in sections)


def _validate_zh_samples(
    conn: sqlite3.Connection,
    entry_count: int,
    example_entries: int,
) -> None:
    huang = _find_entry(conn, "黄")
    huang_sections = _sections_for_row(huang)
    modern = _require_section(huang_sections, "现代释义", "zh sample 黄")
    _expect(
        _section_glosses(modern),
        "zh sample 黄 现代释义 has no senses",
    )
    _expect(
        not any(
            BARE_NUMBER_GLOSS_RE.fullmatch(gloss)
            for gloss in _section_glosses(modern)
        ),
        "zh sample 黄 has a bare-number gloss",
    )
    huang_examples = _entry_examples(huang_sections)
    _expect(huang_examples, "zh sample 黄 has no examples")
    _expect(
        all(_is_clean_example_text(_example_text(example)) for example in huang_examples),
        "zh sample 黄 still has an uncleaned ～ example",
    )
    ancient = _require_section(huang_sections, "古义考据", "zh sample 黄")
    _expect(
        _section_has_content(ancient),
        "zh sample 黄 古义考据 is empty",
    )

    kaixin = _find_entry(conn, "开心")
    kaixin_sections = _sections_for_row(kaixin)
    kaixin_modern = _require_section(
        kaixin_sections, "现代释义", "zh sample 开心"
    )
    kaixin_glosses = list(dict.fromkeys(_section_glosses(kaixin_modern)))
    _expect(
        len(kaixin_glosses) >= 2,
        f"zh sample 开心 needs multiple clean senses, got {kaixin_glosses!r}",
    )
    _expect(
        not any(
            BARE_NUMBER_GLOSS_RE.fullmatch(gloss)
            for gloss in kaixin_glosses
        ),
        "zh sample 开心 has a bare-number gloss",
    )
    kaixin_examples = _entry_examples(kaixin_sections)
    _expect(kaixin_examples, "zh sample 开心 has no examples")
    _expect(
        all(_is_clean_example_text(_example_text(example)) for example in kaixin_examples),
        "zh sample 开心 still has an uncleaned ～ example",
    )

    ziran = _find_entry(conn, "自然")
    _expect(
        _entry_has_content(_sections_for_row(ziran)),
        "zh sample 自然 has no content",
    )

    idiom = _find_entry(conn, "画蛇添足")
    idiom_sections = _sections_for_row(idiom)
    idiom_section = _require_section(
        idiom_sections, "成语释义", "zh sample 画蛇添足"
    )
    idiom_examples = [
        example for example in _section_examples(idiom_section)
        if _example_text(example)
    ]
    _expect(idiom_examples, "zh sample 画蛇添足 has no example")
    clean_citation = False
    for example in idiom_examples:
        text = _example_text(example)
        translation = _example_translation(example)
        if (
            _is_clean_example_text(text)
            and "★" not in text
            and CITATION_RE.search(translation)
        ):
            clean_citation = True
            break
    _expect(
        clean_citation,
        "zh sample 画蛇添足 needs a clean example with citation in translation",
    )

    agou = _find_entry(conn, "阿狗阿猫")
    _expect(
        all(
            not _is_bogus_example_text(_example_text(example))
            for example in _entry_examples(_sections_for_row(agou))
        ),
        "zh sample 阿狗阿猫 has a bogus 无/暂无 example",
    )

    coverage = example_entries / entry_count if entry_count else 0.0
    _expect(
        coverage >= 0.15,
        f"zh example coverage is {coverage:.4f}, expected >= 0.15",
    )
    verify_zh_multidir(conn)


def verify_zh_multidir(conn: sqlite3.Connection) -> dict[str, int]:
    """Verify Schema v4 zh multi-direction coverage (zh-en and zh-ja)."""
    zh_en_entries = int(conn.execute(
        "SELECT COUNT(*) FROM entries WHERE instr(sections_json, ?) > 0",
        (ZH_EN_SECTION,),
    ).fetchone()[0])
    zh_ja_entries = int(conn.execute(
        "SELECT COUNT(*) FROM entries WHERE instr(sections_json, ?) > 0",
        (ZH_JA_SECTION,),
    ).fetchone()[0])
    _expect(
        zh_en_entries > 0,
        f"zh dictionary has no {ZH_EN_SECTION!r} entries",
    )
    _expect(
        zh_ja_entries > 0,
        f"zh dictionary has no {ZH_JA_SECTION!r} entries",
    )
    return {
        "zh_en_entries": zh_en_entries,
        "zh_ja_entries": zh_ja_entries,
    }


def _reading_keys_for_row(row: sqlite3.Row) -> tuple[list[dict[str, Any]], set[str]]:
    readings, err = _decode_readings(
        row["readings_json"],
        entry_id=row["id"],
        headword=str(row["headword"]),
    )
    _expect(not err, f"invalid readings_json: {err}")
    keys: set[str] = set()
    for item in readings:
        r = _clean(item.get("reading"))
        k = _clean(item.get("kana"))
        if r:
            keys.add(r)
        if k:
            keys.add(k)
    return readings, keys


def verify_ja_multi_readings(conn: sqlite3.Connection) -> dict[str, Any]:
    """Verify Schema v4 Japanese multi-reading retention and primary selection."""
    kyou = _find_entry(conn, "今日")
    kyou_readings, kyou_keys = _reading_keys_for_row(kyou)
    _expect(
        _clean(kyou["reading"]) == "きょう",
        f"ja sample 今日 primary reading must be 'きょう', got {kyou['reading']!r}",
    )
    _expect(
        len(kyou_readings) >= 2
        and "きょう" in kyou_keys
        and bool({"こんにち", "こんじつ"} & kyou_keys),
        f"ja sample 今日 must retain multiple readings including きょう/こんにち, got {sorted(kyou_keys)!r}",
    )

    multi_targets: tuple[tuple[str, set[str]], ...] = (
        ("行く", {"いく", "ゆく"}),
        ("上手", {"じょうず"}),
        ("人気", {"にんき"}),
        ("開く", {"ひらく", "あく"}),
        ("辛い", {"からい", "つらい"}),
    )
    summary: dict[str, Any] = {"今日": sorted(kyou_keys)}
    for headword, required_keys in multi_targets:
        row = _find_entry(conn, headword)
        readings, keys = _reading_keys_for_row(row)
        _expect(
            len(readings) >= 2,
            f"ja sample {headword} must have >= 2 readings in readings_json, got {sorted(keys)!r}",
        )
        missing = sorted(required_keys - keys)
        _expect(
            not missing,
            f"ja sample {headword} is missing expected readings {missing!r} (got {sorted(keys)!r})",
        )
        if headword == "上手":
            _expect(
                bool({"うわて", "かみて"} & keys),
                f"ja sample 上手 missing secondary reading うわて/かみて (got {sorted(keys)!r})",
            )
            _require_section(
                _sections_for_row(row),
                ZH_JA_SECTION,
                "ja sample 上手",
            )
        if headword == "人気":
            _expect(
                bool({"ひとけ", "じんき"} & keys),
                f"ja sample 人気 missing secondary reading ひとけ/じんき (got {sorted(keys)!r})",
            )
        summary[headword] = sorted(keys)
    return summary


def _structured_bilingual_examples(section: dict[str, Any]) -> list[Any]:
    structured: list[Any] = []
    for item in _raw_items(section):
        if not isinstance(item, dict):
            continue
        for example in _raw_examples(item):
            if (
                isinstance(example, dict)
                and _example_text(example)
                and _example_translation(example)
            ):
                structured.append(example)
    return structured


def _validate_ja_samples(
    conn: sqlite3.Connection,
    entry_count: int,
    example_entries: int,
) -> None:
    machigai = _find_entry(conn, "間違い")
    machigai_sections = _sections_for_row(machigai)
    pos_tokens = _pos_tokens(machigai["pos"])
    _expect(
        not (pos_tokens & {"CHAR", "CHARACTER", "UNKNOWN"}),
        f"ja sample 間違い has invalid pos={machigai['pos']!r}",
    )
    _expect(
        int(machigai["is_phrase"] or 0) == 0,
        f"ja sample 間違い must have is_phrase=0, got {machigai['is_phrase']!r}",
    )

    zh_sec = _require_section(
        machigai_sections, ZH_JA_SECTION, "ja sample 間違い"
    )
    zh_senses = _section_glosses(zh_sec)
    _expect(
        len(zh_senses) >= 3,
        f"ja sample 間違い {ZH_JA_SECTION} needs >=3 senses, "
        f"got {len(zh_senses)}: {zh_senses!r}",
    )
    _expect(
        _structured_bilingual_examples(zh_sec),
        f"ja sample 間違い {ZH_JA_SECTION} needs structured bilingual examples",
    )

    daily = _require_section(
        machigai_sections, JA_JA_SECTION, "ja sample 間違い"
    )
    daily_glosses = _section_glosses(daily)
    _expect(
        daily_glosses,
        f"ja sample 間違い {JA_JA_SECTION} is empty",
    )
    bogus_base = JA_BOGUS_DAILY_GLOSS.rstrip("。")
    _expect(
        all(
            gloss.strip().rstrip("。") != bogus_base
            for gloss in daily_glosses
        ),
        f"ja sample 間違い {JA_JA_SECTION} only has bogus "
        f"{JA_BOGUS_DAILY_GLOSS!r}",
    )

    en_sec = _require_section(
        machigai_sections, JA_EN_SECTION, "ja sample 間違い"
    )
    _expect(
        _section_glosses(en_sec),
        f"ja sample 間違い {JA_EN_SECTION} has no senses",
    )

    for sample in ("食べる", "美しい"):
        row = _find_entry(conn, sample)
        _expect(
            _entry_has_content(_sections_for_row(row)),
            f"ja sample {sample} has no content",
        )

    coverage = example_entries / entry_count
    _expect(
        coverage >= 0.20,
        f"ja example coverage is {coverage:.4f}, expected >= 0.20",
    )
    verify_ja_multi_readings(conn)


def _validate_en_samples(
    conn: sqlite3.Connection,
    entry_count: int,
    example_entries: int,
) -> None:
    mistake = _find_entry(conn, "mistake")
    pos = _clean(mistake["pos"])
    tokens = _pos_tokens(pos)
    _expect(
        {"NOUN", "VERB"} <= tokens,
        f"en sample mistake pos must include NOUN and VERB, got {pos!r}",
    )
    _expect(
        not ECDICT_RATIO_RE.search(pos),
        f"en sample mistake pos is not normalized: {pos!r}",
    )
    sections = _sections_for_row(mistake)
    zh_sec = _require_section(sections, EN_ZH_SECTION, "en sample mistake")
    en_sec = _require_section(sections, EN_EN_SECTION, "en sample mistake")
    _expect(
        _section_glosses(zh_sec),
        f"en sample mistake {EN_ZH_SECTION} has no senses",
    )
    _expect(
        _section_glosses(en_sec),
        f"en sample mistake {EN_EN_SECTION} has no senses",
    )
    _expect(
        _entry_examples(sections),
        "en sample mistake needs examples",
    )

    abandon = _find_entry(conn, "abandon")
    _expect(
        _entry_has_content(_sections_for_row(abandon)),
        "en sample abandon has no content",
    )

    take_off = _find_entry(conn, "take off", require_phrase=1)
    _expect(
        _entry_has_content(_sections_for_row(take_off)),
        "en sample take off has no content",
    )

    coverage = example_entries / entry_count
    _expect(
        coverage >= 0.10,
        f"en example coverage is {coverage:.4f}, expected >= 0.10",
    )
    verify_en_dual_ipa_and_multidir(conn)


def verify_en_dual_ipa_and_multidir(conn: sqlite3.Connection) -> dict[str, int]:
    """Verify Schema v4 English dual UK/US IPA separation and en-ja direction."""
    en_ja_entries = int(conn.execute(
        "SELECT COUNT(*) FROM entries WHERE instr(sections_json, ?) > 0",
        (EN_JA_SECTION,),
    ).fetchone()[0])
    dual_ipa_entries = int(conn.execute(
        "SELECT COUNT(*) FROM entries WHERE ipa_uk != '' AND ipa_us != ''"
    ).fetchone()[0])
    distinct_uk_us_entries = int(conn.execute(
        "SELECT COUNT(*) FROM entries "
        "WHERE ipa_uk != '' AND ipa_us != '' AND ipa_uk != ipa_us"
    ).fetchone()[0])
    _expect(
        en_ja_entries > 0,
        f"en dictionary has no {EN_JA_SECTION!r} entries",
    )
    _expect(
        dual_ipa_entries > 0,
        "en dictionary has no entries with both ipa_uk and ipa_us",
    )
    _expect(
        distinct_uk_us_entries > 0,
        "en dictionary has no entries with distinct ipa_uk vs ipa_us",
    )
    return {
        "en_ja_entries": en_ja_entries,
        "dual_ipa_entries": dual_ipa_entries,
        "distinct_uk_us_entries": distinct_uk_us_entries,
    }


def _parse_warnings(raw: Any) -> list[str]:
    if not raw:
        return []
    try:
        value = json.loads(str(raw))
    except (TypeError, ValueError, json.JSONDecodeError):
        return [str(raw)]
    if not isinstance(value, list):
        return [str(raw)]
    return [str(item) for item in value]


def _parse_epoch(raw: Any) -> int:
    try:
        return max(0, int(str(raw or "0")))
    except (TypeError, ValueError):
        return 0


def verify_dict_db(
    db_path: Path,
    lang: str,
    *,
    strict_samples: bool = True,
) -> dict[str, Any]:
    """Validate every critical Schema v4 invariant in an offline dictionary.

    Full-scan checks always run.  Production samples and example-coverage
    thresholds run unless ``strict_samples`` is explicitly disabled.
    """
    path = Path(db_path)
    _expect(
        lang in LANGS,
        f"unsupported dictionary language {lang!r}; expected one of {tuple(LANGS)!r}",
    )
    _expect(path.is_file(), f"dictionary database does not exist: {path}")

    try:
        uri = path.resolve().as_uri() + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=10)
        conn.row_factory = sqlite3.Row
        try:
            meta, phrase_count = _check_schema_and_meta(conn, lang)
            try:
                meta_entry_count = int(meta.get("entry_count", "0"))
            except (TypeError, ValueError):
                meta_entry_count = 0
            entry_count, example_entries, section_counts = _validate_all_entries(
                conn, lang
            )
            if strict_samples:
                if lang == "zh":
                    _validate_zh_samples(conn, entry_count, example_entries)
                elif lang == "ja":
                    _validate_ja_samples(conn, entry_count, example_entries)
                elif lang == "en":
                    _validate_en_samples(conn, entry_count, example_entries)
        finally:
            conn.close()
    except sqlite3.Error as exc:
        raise AssertionError(
            f"{lang} dictionary is not a valid SQLite Schema v4 database: {exc}"
        ) from exc

    coverage = example_entries / entry_count if entry_count else 0.0
    return {
        "lang": lang,
        "schema_version": int(str(SCHEMA_VERSION)),
        "entry_count": entry_count,
        "meta_entry_count": meta_entry_count,
        "phrase_count": phrase_count,
        "example_entries": example_entries,
        "example_coverage": round(coverage, 6),
        "section_counts": section_counts,
        "directions": _parse_warnings(meta.get("directions_json")),
        "features": _parse_warnings(meta.get("features_json")),
        "updated_at": _parse_epoch(meta.get("updated_at")),
        "sources": str(meta.get("sources") or ""),
        "warnings": _parse_warnings(meta.get("warnings_json")),
        "strict_samples": strict_samples,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify a Schema v4 offline SQLite dictionary"
    )
    parser.add_argument("--db", required=True, type=Path, help="SQLite dictionary path")
    parser.add_argument(
        "--lang", required=True, choices=tuple(LANGS), help="dictionary language"
    )
    parser.add_argument(
        "--no-strict-samples",
        action="store_true",
        help="skip production sample entries and example-coverage thresholds",
    )
    args = parser.parse_args(argv)
    try:
        stats = verify_dict_db(
            args.db,
            args.lang,
            strict_samples=not args.no_strict_samples,
        )
    except (AssertionError, sqlite3.Error) as exc:
        print(f"Dictionary verification FAILED: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(stats, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
