"""Build the Schema v3 Japanese offline dictionary (dict_ja.db).

Sources: Kaikki jawiktionary, Kaikki zhwiktionary (Japanese entries), Kaikki
English Wiktionary (Japanese entries), JMdict-simplified with examples,
Kanjium pitch accents, and Tatoeba jpn-cmn/jpn-eng sentence pairs.
"""
from __future__ import annotations

import copy
import json
import os
import re
import sqlite3
import tarfile
import tempfile
import unicodedata
from pathlib import Path, PurePosixPath
from typing import Any, Iterable, Iterator
from urllib import request as urlrequest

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
    extract_domain_tag,
    finalize_db,
    iter_kaikki_jsonl,
    kaikki_senses,
    load_tatoeba_bilingual,
    make_rich_section,
    merge_senses_into_sections,
    normalize_key,
    normalize_pos,
    open_build_db,
    order_sections,
    phrase_parts,
    sections_json,
    strip_leading_numbering,
)

JA_SOURCE_URLS: dict[str, str] = {
    "jp": (
        "https://kaikki.org/jawiktionary/%E6%97%A5%E6%9C%AC%E8%AA%9E/"
        "kaikki.org-dictionary-%E6%97%A5%E6%9C%AC%E8%AA%9E.jsonl.gz"
    ),
    "zh": (
        "https://kaikki.org/zhwiktionary/%E6%97%A5%E8%AF%AD/"
        "kaikki.org-dictionary-%E6%97%A5%E8%AF%AD.jsonl.gz"
    ),
    "en": (
        "https://kaikki.org/dictionary/Japanese/"
        "kaikki.org-dictionary-Japanese.jsonl.gz"
    ),
    "accents": (
        "https://github.com/mifunetoshiro/kanjium/raw/master/data/"
        "source_files/raw/accents.txt"
    ),
    "jmdict": (
        "https://api.github.com/repos/scriptin/"
        "jmdict-simplified/releases/latest"
    ),
    "tatoeba_jpn": (
        "https://downloads.tatoeba.org/exports/per_language/jpn/"
        "jpn_sentences.tsv.bz2"
    ),
    "tatoeba_cmn": (
        "https://downloads.tatoeba.org/exports/per_language/cmn/"
        "cmn_sentences.tsv.bz2"
    ),
    "tatoeba_eng": (
        "https://downloads.tatoeba.org/exports/per_language/eng/"
        "eng_sentences.tsv.bz2"
    ),
    "tatoeba_jpn_cmn_links": (
        "https://downloads.tatoeba.org/exports/per_language/jpn/"
        "jpn-cmn_links.tsv.bz2"
    ),
    "tatoeba_jpn_eng_links": (
        "https://downloads.tatoeba.org/exports/per_language/jpn/"
        "jpn-eng_links.tsv.bz2"
    ),
}

JA_SOURCES_DESC = (
    "Kaikki jawiktionary + zhwiktionary + English Wiktionary (Japanese) + "
    "JMdict + Kanjium + Tatoeba"
)

_JA_ZH_LABEL = "中日释义"
_JA_JA_LABEL = "日日释义"
_JA_EN_LABEL = "日英释义"
_GH_UA = "ReaderHub-DictBuilder/3.0"

_SOURCE_FILENAMES: dict[str, str] = {
    "jp": "kaikki_ja_jawiktionary.jsonl.gz",
    "zh": "kaikki_ja_zhwiktionary.jsonl.gz",
    "en": "kaikki_enwiktionary_ja.jsonl.gz",
    "accents": "accents.txt",
    "jmdict": "jmdict.json",
    "tatoeba_jpn": "jpn_sentences.tsv.bz2",
    "tatoeba_cmn": "cmn_sentences.tsv.bz2",
    "tatoeba_eng": "eng_sentences.tsv.bz2",
    "tatoeba_jpn_cmn_links": "jpn-cmn_links.tsv.bz2",
    "tatoeba_jpn_eng_links": "jpn-eng_links.tsv.bz2",
}

_SOURCE_LABELS: dict[str, str] = {
    "zh": "Kaikki zhwiktionary 日语",
    "en": "Kaikki English Wiktionary (Japanese)",
    "accents": "Kanjium accents",
    "jmdict": "JMdict-simplified",
    "tatoeba_jpn": "Tatoeba jpn 句子",
    "tatoeba_cmn": "Tatoeba cmn 句子",
    "tatoeba_eng": "Tatoeba eng 句子",
    "tatoeba_jpn_cmn_links": "Tatoeba jpn-cmn 链接",
    "tatoeba_jpn_eng_links": "Tatoeba jpn-eng 链接",
}

_KANA_RE = re.compile(r"[\u3040-\u30ff]")
_HIRAGANA_KATAKANA_RE = re.compile(r"^[\u3040-\u30ffー・]+$")
_FORM_TEXT_RE = re.compile(
    r"^[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff"
    r"\u3005\u309d\u309e\u30fd\u30feー]+$"
)
_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
_ZH_PUNCT_END_RE = re.compile(r"[。！？；：，、.!?;:]$")
_SKIP_JP_POS = {"soft-redirect", "soft_redirect", "romanization"}

_STUB_GLOSS_RE = re.compile(
    r"^(?P<kana>[\u3040-\u309f\u30a0-\u30ff]+)の"
    r"(?:漢字表記|当て字|別表記|異表記)[。.]?$"
)
_ZH_HEADER_RE = re.compile(r"^=+.*=+$")
_ZH_NUMBER_RE = re.compile(
    r"^(?:\d+[.．、)）](?!\d)\s*|"
    r"[（(]\s*\d+\s*[)）]\s*|"
    r"[\u2460-\u2473\u2474-\u2487\u2488-\u249b]\s*)"
)
_ZH_POS_ATOMS = sorted(
    {
        "自他五段", "自他上一", "自他下一", "自他サ", "自他五", "自他一",
        "他上一", "他下一", "他五", "他一", "他サ", "自上一", "自下一",
        "自五", "自一", "自サ", "サ変", "サ变", "五段", "一段", "上一",
        "下一", "形动", "形容动", "形容动词", "前缀", "后缀", "接续",
        "助动", "助数", "名", "动", "動", "形", "副", "代", "连", "連",
        "接", "感", "叹", "嘆", "惯", "慣", "数", "數", "助", "サ", "自", "他",
    },
    key=len,
    reverse=True,
)
_ZH_POS_ATOM_ALT = "|".join(re.escape(a) for a in _ZH_POS_ATOMS)
_ZH_POS_PREFIX_RE = re.compile(
    r"^(?P<pos>(?:" + _ZH_POS_ATOM_ALT + r")"
    r"(?:[?？/／·・、•]+(?:" + _ZH_POS_ATOM_ALT + r"))*)"
    r"(?=$|[\s\u3000:：,，。.])"
)
_ZH_INLINE_SEPARATORS = ("\u3000", " / ", "/", "／")
_PHRASE_RE = re.compile(
    r"(?:に違いない|わけがない|ことがある|ことができない|"
    r"わけにはいかない|ざるを得ない|かもしれない|のではない|"
    r"ではありません|にすぎない|にほかならない|とは限らない|"
    r"ようがない|てならない|てはいけない|なくてはならない|"
    r"なければならない|に違いない|ではない)$"
)


def _strip_zh_brackets(text: str) -> str:
    value = re.sub(r"【[^】]*】", "", clean_text(text))
    value = value.replace("【", "").replace("】", "")
    return re.sub(r"^#+\s*", "", value).strip()


def _consume_zh_pos_prefix(text: str) -> tuple[str, str]:
    match = _ZH_POS_PREFIX_RE.match(text)
    if not match:
        return "", text
    raw = match.group("pos").strip()
    rest = text[match.end():].strip()
    return raw, rest


def _looks_ja_example(line: str, headword: str) -> bool:
    if _KANA_RE.search(line):
        return True
    return bool(
        headword
        and headword in line
        and not _ZH_PUNCT_END_RE.search(line)
    )


def _looks_zh_translation(line: str, headword: str) -> bool:
    if _KANA_RE.search(line) or not _CJK_RE.search(line):
        return False
    if headword and headword in line and not _ZH_PUNCT_END_RE.search(line):
        return False
    return True


def _split_inline_zh_example(line: str) -> tuple[str, str] | None:
    for sep in _ZH_INLINE_SEPARATORS:
        if sep not in line:
            continue
        left, right = line.split(sep, 1)
        left = left.strip()
        right = right.strip()
        if (
            left and right
            and _KANA_RE.search(left)
            and _CJK_RE.search(right)
            and not _KANA_RE.search(right)
            and len(left) <= 120 and len(right) <= 120
        ):
            return left, right
    return None


def _parse_zh_examples(lines: list[str], headword: str) -> list[dict[str, str]]:
    examples: list[dict[str, str]] = []
    pending_ja = ""

    def flush_pending(translation: str = "") -> None:
        nonlocal pending_ja
        if pending_ja:
            examples.append({
                "text": pending_ja,
                "reading": "",
                "translation": translation,
            })
        pending_ja = ""

    for raw_line in lines:
        line = clean_text(raw_line)
        if not line:
            continue
        inline = _split_inline_zh_example(line)
        if inline is not None:
            flush_pending()
            examples.append({
                "text": inline[0],
                "reading": "",
                "translation": inline[1],
            })
            continue
        is_ja = _looks_ja_example(line, headword)
        is_zh = _looks_zh_translation(line, headword)
        if pending_ja:
            # A kana-free CJK line immediately after a Japanese example is
            # its translation, even when the headword appears in Chinese.
            if is_zh and not _KANA_RE.search(line):
                flush_pending(line)
                continue
            flush_pending()
        if is_ja and not is_zh:
            pending_ja = line
        elif is_zh and not is_ja:
            continue
        elif is_ja:
            pending_ja = line
    flush_pending()
    return clean_examples(examples)


def parse_zhwiktionary_ja_block(
    raw_gloss: str, headword: str
) -> tuple[list[dict[str, Any]], list[str], str]:
    """Parse zhwiktionary's combined Japanese definition block into v3 data."""
    raw = clean_text(raw_gloss)
    head = clean_text(headword)
    if not raw:
        return [], [], ""
    lines = [
        clean_text(line) for line in raw.splitlines()
        if clean_text(line) and not _ZH_HEADER_RE.match(clean_text(line))
    ]
    if not lines:
        return [], [], ""

    readings: list[str] = []
    first = lines[0]
    if "【" in first:
        for inner in re.findall(r"【([^】]*)】", first):
            candidate = inner.strip()
            if candidate and _HIRAGANA_KATAKANA_RE.fullmatch(candidate):
                readings.append(candidate)
        cleaned = re.sub(r"【[^】]*】", "", first).strip()
        if head and cleaned.startswith(head):
            cleaned = cleaned[len(head):].strip()
        if cleaned and cleaned != head:
            lines[0] = cleaned
        else:
            lines = lines[1:]
    elif head and first == head:
        lines = lines[1:]
    if not lines:
        return [], dedupe_strings(readings), ""

    blocks: list[dict[str, Any]] = []
    pos_values: list[str] = []
    current: dict[str, Any] | None = None
    pending_pos = ""

    def start_block(first_line: str = "", raw_pos: str = "") -> dict[str, Any]:
        block = {
            "lines": [first_line] if first_line else [],
            "pos_raw": raw_pos,
        }
        blocks.append(block)
        return block

    for line in lines:
        numbered = _ZH_NUMBER_RE.match(line)
        if numbered:
            body = line[numbered.end():].strip()
            pos_raw, rest = _consume_zh_pos_prefix(body)
            if pos_raw:
                pos_values.append(pos_raw)
            current = start_block(rest, pos_raw or pending_pos)
            pending_pos = ""
            continue
        pos_raw, rest = _consume_zh_pos_prefix(line)
        if pos_raw:
            pos_values.append(pos_raw)
            if rest:
                if current is None or current["lines"]:
                    current = start_block(rest, pos_raw)
                else:
                    current["pos_raw"] = pos_raw
                    current["lines"].append(rest)
            else:
                if current is not None and current["lines"]:
                    current = None
                pending_pos = pos_raw
            continue
        if current is None:
            current = start_block(line, pending_pos)
            pending_pos = ""
        else:
            current["lines"].append(line)

    senses: list[dict[str, Any]] = []
    common_pos = ""
    if pos_values:
        normalized_values = [_normalize_ja_pos(raw, head) for raw in pos_values]
        common_pos = _combine_pos(normalized_values, head)
    for block in blocks:
        block_lines = block.get("lines") or []
        if not block_lines:
            continue
        gloss_line = clean_text(block_lines[0])
        gloss_line = _strip_zh_brackets(strip_leading_numbering(gloss_line))
        domain, gloss = extract_domain_tag(gloss_line)
        gloss = _strip_zh_brackets(strip_leading_numbering(gloss))
        if not gloss:
            continue
        examples = _parse_zh_examples(block_lines[1:], head)
        sense: dict[str, Any] = {"gloss": gloss, "examples": examples}
        if domain:
            sense["domain"] = domain
        senses.append(sense)

    if not common_pos and pos_values:
        common_pos = _combine_pos(
            [_normalize_ja_pos(raw, head) for raw in pos_values], head
        )
    return (
        dedupe_senses(senses, limit=MAX_EXAMPLES),
        dedupe_strings(readings),
        common_pos,
    )


def _validate_tar_member(member: tarfile.TarInfo) -> bool:
    name = member.name
    if "\x00" in name or "\\" in name:
        raise RuntimeError(f"unsafe tar member path: {name!r}")
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts:
        raise RuntimeError(f"unsafe tar member path: {name!r}")
    if member.issym() or member.islnk():
        return False
    return member.isfile()


def _extract_jmdict_json(archive: Path, dst: Path) -> Path:
    """Safely stream the JMdict JSON member out of its release archive."""
    archive = Path(archive)
    dst = Path(dst)
    dst.parent.mkdir(parents=True, exist_ok=True)
    selected: tarfile.TarInfo | None = None
    with tarfile.open(archive, "r:*") as tf:
        members = tf.getmembers()
        for member in members:
            _validate_tar_member(member)
        candidates = [
            member for member in members
            if _validate_tar_member(member)
            and PurePosixPath(member.name).name.endswith(".json")
        ]
        if candidates:
            selected = max(candidates, key=lambda m: m.size)
        if selected is None:
            raise RuntimeError(f"JMdict archive has no JSON member: {archive}")
        source = tf.extractfile(selected)
        if source is None:
            raise RuntimeError(
                f"JMdict archive member is not a regular file: {selected.name}"
            )
        tmp = dst.with_name(dst.name + ".tmp")
        with source, tmp.open("wb") as out:
            while True:
                chunk = source.read(1024 * 1024)
                if not chunk:
                    break
                out.write(chunk)
    if not tmp.is_file() or tmp.stat().st_size == 0:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"JMdict JSON extraction produced an empty file: {dst}")
    os.replace(tmp, dst)
    return dst


def _pick_jmdict_asset(release: dict[str, Any]) -> dict[str, Any]:
    assets = release.get("assets") if isinstance(release, dict) else None
    if not isinstance(assets, list):
        raise RuntimeError("JMdict release response has no assets")
    usable = [
        asset for asset in assets
        if isinstance(asset, dict)
        and isinstance(asset.get("name"), str)
        and asset["name"].endswith(".json.tgz")
        and isinstance(asset.get("browser_download_url"), str)
    ]
    for prefix in (
        "jmdict-examples-eng-",
        "jmdict-eng-common-",
        "jmdict-eng-",
    ):
        for asset in usable:
            if asset["name"].startswith(prefix):
                return asset
    raise RuntimeError("JMdict release has no suitable .json.tgz asset")


def _github_release_json(url: str) -> dict[str, Any]:
    headers = {
        "User-Agent": _GH_UA,
        "Accept": "application/vnd.github+json",
    }
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urlrequest.Request(url, headers=headers)
    with urlrequest.urlopen(request, timeout=60) as response:
        payload = response.read().decode("utf-8", errors="replace")
    value = json.loads(payload)
    if not isinstance(value, dict):
        raise RuntimeError("JMdict release API returned a non-object response")
    return value


def _download_jmdict(work_dir: Path) -> Path:
    release = _github_release_json(JA_SOURCE_URLS["jmdict"])
    asset = _pick_jmdict_asset(release)
    asset_name = str(asset["name"])
    if asset_name != PurePosixPath(asset_name).name or "\\" in asset_name:
        raise RuntimeError(f"unsafe JMdict asset name: {asset_name!r}")
    archive = work_dir / asset_name
    download_url(str(asset["browser_download_url"]), archive)
    return _extract_jmdict_json(archive, work_dir / _SOURCE_FILENAMES["jmdict"])


def download_ja_sources(
    work_dir: Path,
) -> tuple[dict[str, Path | None], list[str]]:
    """Download every JA source; required jawiktionary fails hard."""
    work_dir = Path(work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    result: dict[str, Path | None] = {name: None for name in JA_SOURCE_URLS}
    warnings: list[str] = []

    jp_dst = work_dir / _SOURCE_FILENAMES["jp"]
    try:
        download_url(JA_SOURCE_URLS["jp"], jp_dst)
        if not jp_dst.is_file() or jp_dst.stat().st_size == 0:
            raise RuntimeError("download produced an empty file")
        result["jp"] = jp_dst
    except Exception as exc:
        raise RuntimeError(f"必需源 Kaikki jawiktionary 下载失败: {exc}") from exc

    for name in (
        "zh", "en", "accents", "tatoeba_jpn", "tatoeba_cmn",
        "tatoeba_eng", "tatoeba_jpn_cmn_links", "tatoeba_jpn_eng_links",
    ):
        dst = work_dir / _SOURCE_FILENAMES[name]
        try:
            download_url(JA_SOURCE_URLS[name], dst)
            if not dst.is_file() or dst.stat().st_size == 0:
                raise RuntimeError("download produced an empty file")
            result[name] = dst
        except Exception as exc:
            warnings.append(f"已跳过 {_SOURCE_LABELS[name]}（{exc}）")

    try:
        result["jmdict"] = _download_jmdict(work_dir)
    except Exception as exc:
        warnings.append(f"已跳过 {_SOURCE_LABELS['jmdict']}（{exc}）")
    return result, warnings

_JA_POS_ALIASES = {
    "auxiliary_verb": "aux", "aux_verb": "aux", "auxiliary": "aux",
    "interjection": "interj", "prepositional_phrase": "phrase",
    "expression": "phrase", "adjectival_noun": "adj",
    "proper_noun": "name", "postposition": "part", "numeric": "num",
    "number": "num", "adj_na": "adj", "adj_i": "adj", "adj_no": "adj",
    "intransitive_verb": "verb", "transitive_verb": "verb",
    "verb_form": "verb", "unknown": "", "none": "", "n/a": "",
}


def _normalize_ja_pos(raw_pos: Any, headword: str = "") -> str:
    text = clean_text(raw_pos)
    if not text:
        return ""
    key = re.sub(
        r"[\s\-]+", "_",
        unicodedata.normalize("NFKC", text).casefold(),
    ).strip("_")
    if key in {"unknown", "none", "n/a"}:
        return ""
    mapped = _JA_POS_ALIASES.get(key, text)
    mapped = mapped.replace("?", "·").replace("？", "·").replace("•", "·")
    return normalize_pos(mapped, headword)


def _combine_pos(raw_positions: Iterable[Any], headword: str = "") -> str:
    tokens: list[str] = []
    for raw in raw_positions:
        normalized = _normalize_ja_pos(raw, headword)
        if not normalized:
            continue
        for token in normalized.split(" · "):
            if token and token not in tokens:
                tokens.append(token)
    if not tokens:
        return ""
    combined = normalize_pos(" · ".join(tokens[:2]), headword)
    return combined or " · ".join(tokens[:2])


def _ja_phrase_word(headword: str, pos: str) -> bool:
    """Conservative phrase detector; ordinary short nouns stay out."""
    normalized = normalize_key(headword, "ja")
    tokens = {
        token.strip().upper()
        for token in re.split(r"\s*[·•|/,;，]\s*", clean_text(pos))
        if token.strip()
    }
    if tokens & {
        "PHRASE", "IDIOM", "PROVERB", "EXPRESSION", "PREP_PHRASE",
    }:
        return True
    if len(normalized) < 5:
        return False
    if re.search(r"\s", clean_text(headword)):
        return True
    return bool(_PHRASE_RE.search(normalized))


def _accent_word_key(value: Any) -> str:
    return unicodedata.normalize("NFKC", clean_text(value))


def _format_pitch(raw: Any) -> str:
    text = clean_text(raw)
    if not text:
        return ""
    values: list[str] = []
    for part in re.split(r"[,/、\s]+", text):
        part = part.strip()
        if part.isdigit() and part not in values:
            values.append(part)
    return "/".join(f"[{value}]" for value in values)


def _load_accents_text(
    text: str | None,
) -> tuple[dict[str, str], dict[tuple[str, str], str]]:
    by_word: dict[str, str] = {}
    by_pair: dict[tuple[str, str], str] = {}
    if not text:
        return by_word, by_pair
    for raw_line in str(text).splitlines():
        line = raw_line.rstrip("\r\n")
        if not line or line.startswith("#"):
            continue
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        headword = parts[0].strip()
        reading = parts[1].replace("\u200b", "").strip()
        pitch = _format_pitch(parts[2])
        if not headword or not pitch:
            continue
        hk = _accent_word_key(headword)
        rk = _accent_word_key(reading)
        if hk and hk not in by_word:
            by_word[hk] = pitch
        if hk and rk:
            by_pair.setdefault((hk, rk), pitch)
    return by_word, by_pair


def _pitch_for(
    headword: str,
    reading: str,
    accents: tuple[dict[str, str], dict[tuple[str, str], str]],
) -> str:
    by_word, by_pair = accents
    hk = _accent_word_key(headword)
    rk = _accent_word_key(reading)
    if hk and rk and (hk, rk) in by_pair:
        return by_pair[(hk, rk)]
    return by_word.get(hk, "")


def _is_kana_only(value: str) -> bool:
    return bool(value and _HIRAGANA_KATAKANA_RE.fullmatch(value))


def _record_lang_ok(record: dict[str, Any]) -> bool:
    code = clean_text(record.get("lang_code")).casefold()
    if code and code not in {"ja", "jpn"}:
        return False
    lang = clean_text(record.get("lang")).casefold()
    if lang and lang not in {"日本語", "日语", "japanese"}:
        return False
    return True


def _extract_ja_reading(record: dict[str, Any], headword: str) -> str:
    preferred: list[str] = []
    fallback: list[str] = []
    for raw_form in record.get("forms") or []:
        if not isinstance(raw_form, dict):
            continue
        form = clean_text(raw_form.get("form"))
        tags = {
            str(tag).strip().casefold()
            for tag in (raw_form.get("tags") or [])
            if str(tag).strip()
        }
        ruby = raw_form.get("ruby")
        if isinstance(ruby, list) and form == headword:
            pieces: list[str] = []
            for pair in ruby:
                if isinstance(pair, (list, tuple)) and len(pair) >= 2:
                    pieces.append(clean_text(pair[1]))
                else:
                    pieces = []
                    break
            ruby_text = "".join(pieces)
            if _is_kana_only(ruby_text):
                preferred.append(ruby_text)
        if not form or not _is_kana_only(form):
            continue
        if "romanization" in tags:
            continue
        target = fallback if "historical" in tags else preferred
        target.append(form)
    for sound in record.get("sounds") or []:
        if not isinstance(sound, dict):
            continue
        other = clean_text(sound.get("other"))
        if _is_kana_only(other):
            preferred.append(other)
    if _is_kana_only(headword):
        fallback.append(headword)
    candidates = dedupe_strings([*preferred, *fallback])
    for candidate in candidates:
        if not re.search(r"[\u30a1-\u30f6]", candidate):
            return candidate
    return candidates[0] if candidates else ""


def _record_forms(
    record: dict[str, Any], headword: str, reading: str
) -> list[str]:
    forms: list[str] = []
    skip_tags = {
        "romanization", "table-tags", "inflection-template",
        "source", "translation",
    }
    for raw_form in record.get("forms") or []:
        if not isinstance(raw_form, dict):
            continue
        form = clean_text(raw_form.get("form"))
        if not form or len(form) > 32 or form == headword:
            continue
        if not _FORM_TEXT_RE.fullmatch(form):
            continue
        tags = {
            str(tag).strip().casefold()
            for tag in (raw_form.get("tags") or [])
            if str(tag).strip()
        }
        if tags & skip_tags:
            continue
        forms.append(form)
    if reading and reading != headword and _is_kana_only(reading):
        forms.append(reading)
    return dedupe_strings(forms)


def _stub_targets_from_senses(
    senses: list[dict[str, Any]], reading: str
) -> list[str]:
    targets: list[str] = []
    for sense in senses:
        gloss = clean_text(sense.get("gloss"))
        match = _STUB_GLOSS_RE.fullmatch(gloss)
        if match:
            targets.append(match.group("kana"))
    if not targets and reading and _is_kana_only(reading):
        targets.append(reading)
    return dedupe_strings(targets)


def _new_base_entry(headword: str) -> dict[str, Any]:
    return {
        "headword": headword,
        "normalized": normalize_key(headword, "ja"),
        "reading": "",
        "pos_values": [],
        "sections": [],
        "forms": [],
        "freq": 0,
        "source_name": "Kaikki jawiktionary",
        "stub_only": False,
        "stub_targets": [],
        "has_real_daily": False,
    }


def _merge_jp_record(
    base_by_headword: dict[str, dict[str, Any]], record: dict[str, Any]
) -> None:
    if not isinstance(record, dict) or not _record_lang_ok(record):
        return
    word = clean_text(record.get("word"))
    if not word:
        return
    raw_pos = clean_text(record.get("pos"))
    raw_pos_key = raw_pos.casefold()
    if raw_pos_key in _SKIP_JP_POS:
        return
    senses = kaikki_senses(record, headword=word)
    pos = _normalize_ja_pos(raw_pos, word)
    entry = base_by_headword.get(word)
    if not senses and entry is None:
        return
    if entry is None:
        entry = _new_base_entry(word)
        base_by_headword[word] = entry
    reading = _extract_ja_reading(record, word)
    if reading and not entry["reading"]:
        entry["reading"] = reading
    entry["forms"].extend(_record_forms(record, word, reading))
    if not senses:
        if pos:
            entry["pos_values"].append(pos)
        return
    glosses = [
        clean_text(sense.get("gloss")) for sense in senses
        if clean_text(sense.get("gloss"))
    ]
    is_stub = (
        raw_pos_key in {"character", "char"}
        and bool(glosses)
        and all(_STUB_GLOSS_RE.fullmatch(gloss) for gloss in glosses)
    )
    if is_stub:
        if not entry["has_real_daily"]:
            entry["stub_only"] = True
            entry["stub_targets"].extend(
                _stub_targets_from_senses(senses, reading)
            )
        return
    merge_senses_into_sections(
        entry["sections"],
        _JA_JA_LABEL,
        pos,
        senses,
        headword=word,
        append_without_examples=True,
    )
    entry["has_real_daily"] = True
    entry["stub_only"] = False
    if pos:
        entry["pos_values"].append(pos)


def _load_zh_entries(
    records: Iterable[dict[str, Any]] | None,
) -> dict[str, dict[str, Any]]:
    grouped: dict[str, dict[str, Any]] = {}
    if records is None:
        return grouped
    for record in records:
        if not isinstance(record, dict) or not _record_lang_ok(record):
            continue
        word = clean_text(record.get("word"))
        if not word:
            continue
        item = grouped.setdefault(word, {
            "headword": word,
            "normalized": normalize_key(word, "ja"),
            "senses": [],
            "readings": [],
            "pos_values": [],
        })
        record_pos = _normalize_ja_pos(record.get("pos"), word)
        if record_pos:
            item["pos_values"].append(record_pos)
        for raw_sense in record.get("senses") or []:
            if not isinstance(raw_sense, dict):
                continue
            glosses = raw_sense.get("glosses") or raw_sense.get("raw_glosses") or []
            if isinstance(glosses, str):
                glosses = [glosses]
            extra_examples: list[dict[str, Any]] = []
            for parsed_sense in kaikki_senses(
                {"senses": [raw_sense]}, headword=word
            ):
                extra_examples.extend(parsed_sense.get("examples") or [])
            for raw_gloss in glosses:
                senses, readings, pos = parse_zhwiktionary_ja_block(
                    str(raw_gloss), word
                )
                if extra_examples:
                    for parsed in senses:
                        if not parsed.get("examples"):
                            parsed["examples"] = clean_examples(
                                extra_examples, limit=MAX_EXAMPLES
                            )
                            break
                item["senses"].extend(senses)
                item["readings"].extend(readings)
                if pos:
                    item["pos_values"].append(pos)
        item["readings"] = dedupe_strings(item["readings"])
        item["senses"] = dedupe_senses(item["senses"], limit=MAX_EXAMPLES)
    return grouped


def _merge_zh_into_base(
    base_by_headword: dict[str, dict[str, Any]],
    zh_entries: dict[str, dict[str, Any]],
) -> None:
    for word, zh in zh_entries.items():
        senses = zh.get("senses") or []
        if not senses:
            continue
        pos = _combine_pos(zh.get("pos_values") or [], word)
        entry = base_by_headword.get(word)
        if entry is None:
            entry = _new_base_entry(word)
            entry["source_name"] = "Kaikki zhwiktionary"
            base_by_headword[word] = entry
        merge_senses_into_sections(
            entry["sections"],
            _JA_ZH_LABEL,
            pos or _combine_pos(entry["pos_values"], word),
            senses,
            headword=word,
            append_without_examples=True,
        )
        if pos:
            entry["pos_values"].append(pos)
        readings = zh.get("readings") or []
        if readings and not entry["reading"]:
            entry["reading"] = readings[0]
        if readings:
            entry["forms"].extend(readings)


def _find_section(
    sections: list[dict[str, Any]], label: str
) -> dict[str, Any] | None:
    for section in sections:
        if isinstance(section, dict) and clean_text(section.get("label")) == label:
            return section
    return None


def _section_example_count(section: dict[str, Any] | None) -> int:
    if not section:
        return 0
    count = 0
    for item in section.get("items") or []:
        if isinstance(item, dict):
            count += len(item.get("examples") or [])
    return count


def _filter_daily_items(items: Iterable[Any]) -> list[dict[str, Any]]:
    clean_items = [item for item in items if isinstance(item, dict)]
    non_conjugation = [
        item for item in clean_items
        if not re.search(r"(?:の連用形|連用形)[。.]?$", clean_text(item.get("gloss")))
    ]
    return non_conjugation or clean_items


def _candidate_score(
    entry: dict[str, Any], target: str
) -> tuple[int, int, int, int] | None:
    section = _find_section(entry.get("sections") or [], _JA_JA_LABEL)
    if not section:
        return None
    items = _filter_daily_items(section.get("items") or [])
    if not items:
        return None
    example_count = sum(len(item.get("examples") or []) for item in items)
    pos = _combine_pos(entry.get("pos_values") or [], entry["headword"])
    pos_bonus = int(bool(pos))
    if any(token in pos for token in ("NOUN", "VERB", "ADJ")):
        pos_bonus += 2
    exact_bonus = int(entry["normalized"] == normalize_key(target, "ja"))
    return (len(items), example_count, pos_bonus, exact_bonus)


def _resolve_kanji_stubs(
    base_by_headword: dict[str, dict[str, Any]],
) -> None:
    kana_by_norm: dict[str, list[dict[str, Any]]] = {}
    for entry in base_by_headword.values():
        if not entry.get("has_real_daily"):
            continue
        if not _is_kana_only(entry["headword"]):
            continue
        kana_by_norm.setdefault(entry["normalized"], []).append(entry)

    for word, entry in list(base_by_headword.items()):
        if not entry.get("stub_only"):
            if not entry.get("sections"):
                base_by_headword.pop(word, None)
            continue
        candidates: list[dict[str, Any]] = []
        targets = dedupe_strings([
            *(entry.get("stub_targets") or []),
            entry.get("reading") or "",
        ])
        for target in targets:
            candidates.extend(
                kana_by_norm.get(normalize_key(target, "ja"), [])
            )
        scored: list[tuple[tuple[int, int, int, int], dict[str, Any]]] = []
        seen_ids: set[int] = set()
        for candidate in candidates:
            if id(candidate) in seen_ids:
                continue
            seen_ids.add(id(candidate))
            score = _candidate_score(
                candidate, targets[0] if targets else word
            )
            if score is not None:
                scored.append((score, candidate))
        if not scored:
            entry["stub_only"] = False
            if not entry.get("sections"):
                base_by_headword.pop(word, None)
            continue
        scored.sort(key=lambda pair: pair[0], reverse=True)
        chosen = scored[0][1]
        candidate_section = _find_section(
            chosen.get("sections") or [], _JA_JA_LABEL
        )
        if candidate_section is None:
            entry["stub_only"] = False
            continue
        chosen_items = _filter_daily_items(candidate_section.get("items") or [])
        if not chosen_items:
            entry["stub_only"] = False
            continue
        chosen_pos = _combine_pos(
            chosen.get("pos_values") or [], chosen["headword"]
        ) or _normalize_ja_pos(candidate_section.get("pos"), chosen["headword"])
        entry["sections"] = [
            section for section in entry.get("sections") or []
            if clean_text(section.get("label")) != _JA_JA_LABEL
        ]
        entry["sections"].append({
            "label": _JA_JA_LABEL,
            "pos": chosen_pos,
            "items": copy.deepcopy(chosen_items),
        })
        if chosen_pos:
            entry["pos_values"] = [chosen_pos]
        if not entry["reading"] and targets:
            entry["reading"] = targets[0]
        entry["forms"].extend(chosen.get("forms") or [])
        entry["stub_only"] = False
        entry["has_real_daily"] = True


def _prepare_entry_sections(
    sections: list[dict[str, Any]], headword: str, entry_pos: str
) -> list[dict[str, Any]]:
    prepared: list[dict[str, Any]] = []
    for raw in sections:
        if not isinstance(raw, dict):
            continue
        items = [
            item for item in (raw.get("items") or [])
            if isinstance(item, dict) and (item.get("gloss") or item.get("examples"))
        ]
        if not items:
            continue
        section_pos = _normalize_ja_pos(raw.get("pos"), headword) or entry_pos
        section = {
            "label": clean_text(raw.get("label")),
            "pos": section_pos,
            "items": items,
        }
        prepared.append(section)
    return order_sections(prepared, "ja")


def _normalized_forms(
    entry: dict[str, Any], headword: str, reading: str
) -> list[tuple[str, str]]:
    lemma_norm = normalize_key(headword, "ja")
    raw_forms = list(entry.get("forms") or [])
    if reading:
        raw_forms.append(reading)
    out: list[tuple[str, str]] = []
    seen: set[str] = set()
    for raw_form in raw_forms:
        form = normalize_key(raw_form, "ja")
        if not form or form == lemma_norm or form in seen:
            continue
        seen.add(form)
        out.append((form, headword))
    return out


def _insert_base_entries(
    conn: sqlite3.Connection,
    base_by_headword: dict[str, dict[str, Any]],
    accents: tuple[dict[str, str], dict[tuple[str, str], str]],
) -> None:
    entry_batch: list[tuple[Any, ...]] = []
    form_batch: list[tuple[str, str]] = []
    phrase_batch: list[tuple[Any, ...]] = []
    phrase_seen: set[str] = set()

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

    for entry in base_by_headword.values():
        headword = clean_text(entry.get("headword"))
        if not headword:
            continue
        pos = _combine_pos(entry.get("pos_values") or [], headword)
        raw_sections = entry.get("sections") or []
        if not pos:
            for section in raw_sections:
                candidate = _normalize_ja_pos(section.get("pos"), headword)
                if candidate:
                    pos = candidate
                    break
        sections = _prepare_entry_sections(raw_sections, headword, pos)
        if not sections:
            continue
        if not pos:
            pos = clean_text(sections[0].get("pos"))
        normalized = normalize_key(headword, "ja")
        if not normalized:
            continue
        reading = clean_text(entry.get("reading"))
        pitch = _pitch_for(headword, reading, accents)
        is_phrase = int(_ja_phrase_word(headword, pos))
        entry_batch.append((
            headword,
            normalized,
            reading,
            pitch,
            pos,
            clean_text(entry.get("source_name")) or "Kaikki jawiktionary",
            sections_json(sections, "ja"),
            int(entry.get("freq") or 0),
            is_phrase,
        ))
        form_batch.extend(_normalized_forms(entry, headword, reading))
        if is_phrase and normalized not in phrase_seen:
            phrase_seen.add(normalized)
            phrase_batch.append(phrase_parts(headword, normalized, "ja"))
        if len(entry_batch) >= 2000:
            flush()
    flush()
    conn.commit()


def _decode_sections(raw: Any) -> list[dict[str, Any]]:
    try:
        value = json.loads(str(raw or "[]"))
    except (TypeError, ValueError, json.JSONDecodeError):
        return []
    if not isinstance(value, list):
        return []
    return [section for section in value if isinstance(section, dict)]


def _rows_for_norm(
    conn: sqlite3.Connection, normalized: str
) -> list[sqlite3.Row]:
    return list(conn.execute(
        "SELECT id, headword, normalized, reading, pitch, pos, "
        "source_name, sections_json, freq, is_phrase "
        "FROM entries WHERE normalized = ? ORDER BY id",
        (normalized,),
    ))


def _choose_row(
    rows: list[sqlite3.Row], preferred_headword: str
) -> sqlite3.Row | None:
    if not rows:
        return None
    for row in rows:
        if clean_text(row["headword"]) == preferred_headword:
            return row
    return max(rows, key=lambda row: len(str(row["sections_json"] or "")))


def _cap_label_items(
    sections: list[dict[str, Any]], label: str, limit: int
) -> None:
    section = _find_section(sections, label)
    if section and isinstance(section.get("items"), list):
        section["items"] = section["items"][:limit]


def _ensure_phrase_row(
    conn: sqlite3.Connection, headword: str, normalized: str
) -> None:
    if not normalized:
        return
    exists = conn.execute(
        "SELECT 1 FROM phrases WHERE normalized = ? LIMIT 1",
        (normalized,),
    ).fetchone()
    if not exists:
        conn.execute(
            INSERT_PHRASE_SQL, phrase_parts(headword, normalized, "ja")
        )


def _enrich_en_records(
    conn: sqlite3.Connection,
    records: Iterable[dict[str, Any]] | None,
    accents: tuple[dict[str, str], dict[tuple[str, str], str]],
) -> None:
    if records is None:
        return
    pending = 0
    form_batch: list[tuple[str, str]] = []

    def flush_forms() -> None:
        if form_batch:
            conn.executemany(INSERT_FORM_SQL, form_batch)
            form_batch.clear()

    for record in records:
        if not isinstance(record, dict) or not _record_lang_ok(record):
            continue
        word = clean_text(record.get("word"))
        raw_pos_key = clean_text(record.get("pos")).casefold()
        if not word or raw_pos_key in _SKIP_JP_POS:
            continue
        if raw_pos_key in {"character", "char"} and len(word) <= 1:
            continue
        senses = dedupe_senses(
            kaikki_senses(record, headword=word), limit=MAX_EXAMPLES
        )[:6]
        if not senses:
            continue
        normalized = normalize_key(word, "ja")
        if not normalized:
            continue
        row = _choose_row(_rows_for_norm(conn, normalized), word)
        if row is None:
            continue
        pos = _normalize_ja_pos(record.get("pos"), word)
        sections = _decode_sections(row["sections_json"])
        merge_senses_into_sections(
            sections,
            _JA_EN_LABEL,
            pos or clean_text(row["pos"]),
            senses,
            headword=word,
            append_without_examples=True,
        )
        _cap_label_items(sections, _JA_EN_LABEL, 6)
        reading = clean_text(row["reading"])
        extracted = _extract_ja_reading(record, word)
        if not reading and extracted:
            reading = extracted
        row_pos = _normalize_ja_pos(row["pos"], row["headword"])
        if not row_pos and pos:
            row_pos = pos
        headword = clean_text(row["headword"])
        pitch = clean_text(row["pitch"]) or _pitch_for(headword, reading, accents)
        is_phrase = int(_ja_phrase_word(headword, row_pos))
        ordered = order_sections(sections, "ja")
        conn.execute(
            "UPDATE entries SET reading = ?, pitch = ?, pos = ?, "
            "sections_json = ?, is_phrase = ? WHERE id = ?",
            (
                reading, pitch, row_pos, sections_json(ordered, "ja"),
                is_phrase, row["id"],
            ),
        )
        if is_phrase:
            _ensure_phrase_row(conn, headword, clean_text(row["normalized"]))
        lemma_norm = normalize_key(headword, "ja")
        for form in _record_forms(
            record, word, extracted or clean_text(row["reading"])
        ):
            form_norm = normalize_key(form, "ja")
            if form_norm and form_norm != lemma_norm:
                form_batch.append((form_norm, headword))
        if len(form_batch) >= 4000:
            flush_forms()
        pending += 1
        if pending >= 1000:
            flush_forms()
            conn.commit()
            pending = 0
    flush_forms()
    conn.commit()


def _iter_json_words_file(path: Path) -> Iterator[dict[str, Any]]:
    decoder = json.JSONDecoder()
    with Path(path).open("r", encoding="utf-8-sig", errors="replace") as handle:
        buf = ""
        pos = 0
        opened = False
        while not opened:
            match = re.search(r'"words"\s*:\s*\[', buf)
            if match:
                pos = match.end()
                opened = True
                break
            stripped = buf.lstrip()
            if stripped.startswith("["):
                pos = len(buf) - len(stripped) + 1
                opened = True
                break
            more = handle.read(1024 * 1024)
            if not more:
                raise RuntimeError(f"JMdict JSON has no words array: {path}")
            buf += more
        while True:
            while True:
                while pos < len(buf) and (buf[pos].isspace() or buf[pos] == ","):
                    pos += 1
                if pos < len(buf):
                    break
                more = handle.read(1024 * 1024)
                if not more:
                    return
                buf = buf[pos:] + more
                pos = 0
            if pos > 1_000_000:
                buf = buf[pos:]
                pos = 0
            if buf[pos] == "]":
                return
            while True:
                try:
                    value, end = decoder.raw_decode(buf, pos)
                    break
                except json.JSONDecodeError:
                    more = handle.read(1024 * 1024)
                    if not more:
                        raise
                    buf += more
            pos = end
            if isinstance(value, dict):
                yield value


def _iter_jmdict_words(
    jmdict_words: Iterable[dict[str, Any]] | None,
    jmdict_path: Path | None,
) -> Iterator[dict[str, Any]]:
    if jmdict_words is not None:
        for word in jmdict_words:
            if isinstance(word, dict):
                yield word
        return
    if jmdict_path is None:
        return
    path = Path(jmdict_path)
    lower = path.name.lower()
    if lower.endswith((".tgz", ".tar.gz", ".tar")):
        with tempfile.TemporaryDirectory(prefix="rh-jmdict-") as tmp_dir:
            extracted = _extract_jmdict_json(path, Path(tmp_dir) / "jmdict.json")
            yield from _iter_json_words_file(extracted)
    else:
        yield from _iter_json_words_file(path)


def _jmdict_pos_codes(codes: Iterable[Any], headword: str) -> str:
    tokens: list[str] = []

    def add(value: str) -> None:
        for token in value.split(" · "):
            if token and token not in tokens:
                tokens.append(token)

    for raw in codes or []:
        code = clean_text(raw).casefold()
        if not code:
            continue
        if code.startswith("vs"):
            for value in ("NOUN", "VERB"):
                add(value)
        elif code.startswith("v"):
            add("VERB")
        elif code.startswith("adj-"):
            add("ADJ")
        elif code == "n" or code.startswith("n-"):
            add("NOUN")
            if code == "n-suf":
                add("SUFFIX")
            elif code == "n-pref":
                add("PREFIX")
            elif code == "n-adv":
                add("ADV")
        elif code.startswith("adv"):
            add("ADV")
        elif code.startswith("conj"):
            add("CONJ")
        elif code == "exp":
            add("PHRASE")
        elif code == "int":
            add("INTJ")
        elif code == "ctr":
            add("COUNTER")
        elif code == "num":
            add("NUM")
        elif code == "prt":
            add("PART")
        elif code == "pn":
            add("PRON")
        elif code == "pref":
            add("PREFIX")
        elif code == "suf":
            add("SUFFIX")
        elif code.startswith("aux"):
            add("AUX")
        elif code == "abbr":
            add("ABBR")
        elif code == "name":
            add("NAME")
    return _combine_pos(tokens, headword)


def _jmdict_examples(raw_examples: Iterable[Any]) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for raw in raw_examples or []:
        if not isinstance(raw, dict):
            continue
        jpn = ""
        eng = ""
        for sentence in raw.get("sentences") or []:
            if not isinstance(sentence, dict):
                continue
            lang = clean_text(sentence.get("lang")).casefold()
            text = clean_text(sentence.get("text"))
            if lang in {"jpn", "ja"} and text and not jpn:
                jpn = text
            elif lang in {"eng", "en"} and text and not eng:
                eng = text
        if jpn:
            out.append({"text": jpn, "reading": "", "translation": eng})
    return clean_examples(out)


def _jmdict_forms_and_headword(
    word: dict[str, Any],
) -> tuple[str, str, list[str], bool]:
    kanji_items = [
        item for item in (word.get("kanji") or [])
        if isinstance(item, dict) and clean_text(item.get("text"))
    ]
    kana_items = [
        item for item in (word.get("kana") or [])
        if isinstance(item, dict) and clean_text(item.get("text"))
    ]
    kanji = dedupe_strings(item.get("text") for item in kanji_items)
    kana = dedupe_strings(item.get("text") for item in kana_items)
    common_kanji = [
        clean_text(item.get("text")) for item in kanji_items
        if item.get("common") is True
    ]
    common_kana = [
        clean_text(item.get("text")) for item in kana_items
        if item.get("common") is True
    ]
    headword = (
        (common_kanji[0] if common_kanji else "")
        or (common_kana[0] if common_kana else "")
        or (kanji[0] if kanji else "")
        or (kana[0] if kana else "")
    )
    reading = (
        (common_kana[0] if common_kana else "")
        or (kana[0] if kana else "")
    )
    forms = dedupe_strings([*kanji, *kana])
    has_common = bool(
        common_kanji or common_kana
        or any(item.get("common") is True for item in kanji_items + kana_items)
    )
    return headword, reading, forms, has_common


def _jmdict_senses(word: dict[str, Any], headword: str) -> tuple[list[dict[str, Any]], str, bool]:
    senses: list[dict[str, Any]] = []
    pos_values: list[str] = []
    has_examples = False
    for raw_sense in word.get("sense") or []:
        if not isinstance(raw_sense, dict):
            continue
        glosses = [
            clean_text(gloss.get("text"))
            for gloss in (raw_sense.get("gloss") or [])
            if isinstance(gloss, dict) and clean_text(gloss.get("text"))
        ]
        gloss = "；".join(dedupe_strings(glosses))
        examples = _jmdict_examples(raw_sense.get("examples") or [])
        pos = _jmdict_pos_codes(raw_sense.get("partOfSpeech") or [], headword)
        if pos:
            pos_values.append(pos)
        if not gloss and not examples:
            continue
        if examples:
            has_examples = True
        senses.append({"gloss": gloss, "examples": examples})
    clean_senses = dedupe_senses(senses, limit=MAX_EXAMPLES)[:6]
    return clean_senses, _combine_pos(pos_values, headword), has_examples


def _row_for_jmdict(
    conn: sqlite3.Connection,
    headword: str,
    forms: list[str],
) -> sqlite3.Row | None:
    normalized_forms = dedupe_strings(
        normalize_key(form, "ja") for form in forms
    )
    if not normalized_forms:
        return None
    placeholders = ",".join("?" for _ in normalized_forms)
    rows = list(conn.execute(
        "SELECT id, headword, normalized, reading, pitch, pos, "
        "source_name, sections_json, freq, is_phrase "
        f"FROM entries WHERE normalized IN ({placeholders}) ORDER BY id",
        tuple(normalized_forms),
    ))
    for row in rows:
        if clean_text(row["headword"]) == headword:
            return row
    for form in forms:
        for row in rows:
            if clean_text(row["headword"]) == clean_text(form):
                return row
    return _choose_row(rows, "")


def _enrich_jmdict(
    conn: sqlite3.Connection,
    words: Iterable[dict[str, Any]] | None,
    accents: tuple[dict[str, str], dict[tuple[str, str], str]],
) -> None:
    if words is None:
        return
    form_batch: list[tuple[str, str]] = []
    pending = 0

    def flush_forms() -> None:
        if form_batch:
            conn.executemany(INSERT_FORM_SQL, form_batch)
            form_batch.clear()

    def queue_forms(lemma: str, forms: list[str]) -> None:
        lemma_norm = normalize_key(lemma, "ja")
        seen: set[str] = set()
        for form in forms:
            norm = normalize_key(form, "ja")
            if not norm or norm == lemma_norm or norm in seen:
                continue
            seen.add(norm)
            form_batch.append((norm, lemma))
        if len(form_batch) >= 4000:
            flush_forms()

    for word in words:
        if not isinstance(word, dict):
            continue
        headword, reading, forms, has_common = _jmdict_forms_and_headword(word)
        if not headword:
            continue
        senses, pos, has_examples = _jmdict_senses(word, headword)
        if not senses:
            continue
        row = _row_for_jmdict(conn, headword, forms or [headword])
        if row is not None:
            sections = _decode_sections(row["sections_json"])
            has_en = _find_section(sections, _JA_EN_LABEL) is not None
            row_headword = clean_text(row["headword"])
            merge_senses_into_sections(
                sections,
                _JA_EN_LABEL,
                pos or _normalize_ja_pos(row["pos"], row_headword),
                senses,
                headword=row_headword,
                append_without_examples=not has_en,
            )
            _cap_label_items(sections, _JA_EN_LABEL, 6)
            row_reading = clean_text(row["reading"]) or reading
            row_pos = _normalize_ja_pos(row["pos"], row_headword) or pos
            pitch = clean_text(row["pitch"]) or _pitch_for(
                row_headword, row_reading, accents
            )
            is_phrase = int(_ja_phrase_word(row_headword, row_pos))
            ordered = order_sections(sections, "ja")
            freq = max(int(row["freq"] or 0), 1 if has_common else 0)
            conn.execute(
                "UPDATE entries SET reading = ?, pitch = ?, pos = ?, "
                "sections_json = ?, freq = ?, is_phrase = ? WHERE id = ?",
                (
                    row_reading, pitch, row_pos,
                    sections_json(ordered, "ja"), freq, is_phrase, row["id"],
                ),
            )
            if is_phrase:
                _ensure_phrase_row(
                    conn, row_headword, clean_text(row["normalized"])
                )
            queue_forms(row_headword, forms)
            pending += 1
        elif has_common or has_examples:
            section = make_rich_section(
                _JA_EN_LABEL, pos, senses, headword=headword
            )
            if section is None:
                continue
            sections = order_sections([section], "ja")
            normalized = normalize_key(headword, "ja")
            if not normalized:
                continue
            pitch = _pitch_for(headword, reading, accents)
            is_phrase = int(_ja_phrase_word(headword, pos))
            conn.execute(
                INSERT_ENTRY_SQL,
                (
                    headword, normalized, reading, pitch, pos, "JMdict",
                    sections_json(sections, "ja"),
                    1 if has_common else 0, is_phrase,
                ),
            )
            if is_phrase:
                _ensure_phrase_row(conn, headword, normalized)
            queue_forms(headword, forms)
            pending += 1
        if pending >= 500:
            conn.commit()
            pending = 0
        if len(form_batch) >= 4000:
            flush_forms()
    flush_forms()
    conn.commit()


def _collect_tatoeba_targets(
    conn: sqlite3.Connection, label: str
) -> dict[str, dict[str, Any]]:
    targets: dict[str, dict[str, Any]] = {}
    rows = conn.execute(
        "SELECT id, headword, sections_json FROM entries "
        "WHERE instr(sections_json, ?) > 0",
        (label,),
    )
    for row in rows:
        headword = clean_text(row["headword"])
        if not (2 <= len(headword) <= 8):
            continue
        sections = _decode_sections(row["sections_json"])
        section = _find_section(sections, label)
        if not section or _section_example_count(section) > 0:
            continue
        items = section.get("items") or []
        if not items or not isinstance(items[0], dict):
            continue
        if items[0].get("examples"):
            continue
        targets[headword] = {
            "id": row["id"],
            "sections": sections,
            "candidates": [],
        }
    return targets


def _tatoeba_pair_score(pair: tuple[str, str]) -> tuple[int, int]:
    return (len(pair[0]) + len(pair[1]), len(pair[0]))


def _scan_tatoeba_pairs(
    pairs: Iterable[tuple[str, str]] | None,
    targets: dict[str, dict[str, Any]],
) -> None:
    if pairs is None or not targets:
        return
    by_len: dict[int, set[str]] = {}
    prefix_lengths: dict[str, set[int]] = {}
    for headword in targets:
        length = len(headword)
        if not (2 <= length <= 8):
            continue
        by_len.setdefault(length, set()).add(headword)
        prefix_lengths.setdefault(headword[:2], set()).add(length)
    sorted_prefix = {
        prefix: sorted(lengths)
        for prefix, lengths in prefix_lengths.items()
    }
    for raw_pair in pairs:
        if not isinstance(raw_pair, (tuple, list)) or len(raw_pair) < 2:
            continue
        jpn = clean_text(raw_pair[0])
        translation = clean_text(raw_pair[1])
        if not jpn or not translation or len(jpn) > 120 or len(translation) > 120:
            continue
        if "\n" in jpn or "\t" in jpn or "http" in jpn.casefold():
            continue
        found: set[str] = set()
        size = len(jpn)
        for index in range(size - 1):
            lengths = sorted_prefix.get(jpn[index:index + 2])
            if not lengths:
                continue
            remaining = size - index
            for length in lengths:
                if length > remaining:
                    break
                candidate = jpn[index:index + length]
                if candidate in by_len[length]:
                    found.add(candidate)
        for headword in found:
            target = targets[headword]
            candidate_pair = (jpn, translation)
            candidates = target["candidates"]
            if candidate_pair in candidates:
                continue
            if len(candidates) < 2:
                candidates.append(candidate_pair)
            else:
                worst_index = max(
                    range(len(candidates)),
                    key=lambda i: _tatoeba_pair_score(candidates[i]),
                )
                if _tatoeba_pair_score(candidate_pair) < _tatoeba_pair_score(
                    candidates[worst_index]
                ):
                    candidates[worst_index] = candidate_pair


def _apply_tatoeba_examples(
    conn: sqlite3.Connection,
    label: str,
    pairs: Iterable[tuple[str, str]] | None,
) -> None:
    targets = _collect_tatoeba_targets(conn, label)
    if not targets:
        return
    _scan_tatoeba_pairs(pairs, targets)
    for target in targets.values():
        candidates = target["candidates"]
        if not candidates:
            continue
        sections = target["sections"]
        section = _find_section(sections, label)
        if not section or _section_example_count(section) > 0:
            continue
        items = section.get("items") or []
        if not items or not isinstance(items[0], dict):
            continue
        examples = clean_examples(
            [
                {"text": jpn, "reading": "", "translation": translation}
                for jpn, translation in candidates
            ],
            limit=2,
        )
        if not examples:
            continue
        items[0]["examples"] = examples
        ordered = order_sections(sections, "ja")
        conn.execute(
            "UPDATE entries SET sections_json = ? WHERE id = ?",
            (sections_json(ordered, "ja"), target["id"]),
        )
    conn.commit()


def _entry_has_example(sections: list[dict[str, Any]]) -> bool:
    for section in sections:
        for item in section.get("items") or []:
            if not isinstance(item, dict):
                continue
            for example in item.get("examples") or []:
                if isinstance(example, dict) and clean_text(example.get("text")):
                    return True
    return False


def _item_has_content(item: dict[str, Any]) -> bool:
    if clean_text(item.get("gloss")):
        return True
    for example in item.get("examples") or []:
        if isinstance(example, dict) and clean_text(example.get("text")):
            return True
    return False


def _normalize_final_db(
    conn: sqlite3.Connection,
    accents: tuple[dict[str, str], dict[tuple[str, str], str]],
) -> tuple[int, int, int]:
    entry_count = 0
    example_entries = 0
    rows = list(conn.execute(
        "SELECT id, headword, normalized, reading, pitch, pos, "
        "sections_json, freq, is_phrase FROM entries ORDER BY id"
    ))
    for row in rows:
        headword = clean_text(row["headword"])
        sections = _decode_sections(row["sections_json"])
        cleaned_sections: list[dict[str, Any]] = []
        for section in sections:
            items = [
                item for item in (section.get("items") or [])
                if isinstance(item, dict) and _item_has_content(item)
            ]
            if not items:
                continue
            cleaned_sections.append({
                "label": clean_text(section.get("label")),
                "pos": _normalize_ja_pos(section.get("pos"), headword),
                "items": items,
            })
        entry_pos = _combine_pos([row["pos"]], headword)
        if not entry_pos:
            for section in cleaned_sections:
                if clean_text(section.get("pos")):
                    entry_pos = _combine_pos([section["pos"]], headword)
                    break
        if not cleaned_sections:
            conn.execute("DELETE FROM entries WHERE id = ?", (row["id"],))
            conn.execute(
                "DELETE FROM forms WHERE lemma = ?", (headword,)
            )
            continue
        for section in cleaned_sections:
            if not clean_text(section.get("pos")):
                section["pos"] = entry_pos
        ordered = order_sections(cleaned_sections, "ja")
        if not ordered:
            conn.execute("DELETE FROM entries WHERE id = ?", (row["id"],))
            continue
        reading = clean_text(row["reading"])
        pitch = clean_text(row["pitch"]) or _pitch_for(headword, reading, accents)
        is_phrase = int(_ja_phrase_word(headword, entry_pos))
        new_json = sections_json(ordered, "ja")
        if (
            new_json != row["sections_json"]
            or entry_pos != clean_text(row["pos"])
            or pitch != clean_text(row["pitch"])
            or is_phrase != int(row["is_phrase"] or 0)
        ):
            conn.execute(
                "UPDATE entries SET pitch = ?, pos = ?, sections_json = ?, "
                "is_phrase = ? WHERE id = ?",
                (pitch, entry_pos, new_json, is_phrase, row["id"]),
            )
        entry_count += 1
        if _entry_has_example(ordered):
            example_entries += 1
    conn.execute("DELETE FROM phrases")
    phrase_rows = [
        phrase_parts(
            clean_text(row["headword"]),
            clean_text(row["normalized"]),
            "ja",
        )
        for row in conn.execute(
            "SELECT headword, normalized FROM entries "
            "WHERE is_phrase = 1 ORDER BY id"
        )
        if clean_text(row["normalized"])
    ]
    if phrase_rows:
        conn.executemany(INSERT_PHRASE_SQL, phrase_rows)
    conn.execute(
        "DELETE FROM forms WHERE rowid NOT IN ("
        "SELECT MIN(rowid) FROM forms GROUP BY form, lemma)"
    )
    conn.commit()
    return entry_count, len(phrase_rows), example_entries


def _iter_input_records(
    records: Iterable[dict[str, Any]] | None,
    path: Path | None,
) -> Iterator[dict[str, Any]]:
    if records is not None:
        for record in records:
            if isinstance(record, dict):
                yield record
    elif path is not None:
        yield from iter_kaikki_jsonl(Path(path))


def _load_accents(
    accents_text: str | None,
    accents_path: Path | None,
    warnings: list[str],
) -> tuple[dict[str, str], dict[tuple[str, str], str]]:
    if accents_text is not None:
        return _load_accents_text(accents_text)
    if accents_path is None:
        return {}, {}
    try:
        return _load_accents_text(
            Path(accents_path).read_text(encoding="utf-8", errors="replace")
        )
    except Exception as exc:
        warnings.append(f"Kanjium accents 读取失败（{exc}）")
        return {}, {}


def build_ja_database(
    db_path: Path,
    *,
    jp_records: Iterable[dict[str, Any]] | None = None,
    zh_records: Iterable[dict[str, Any]] | None = None,
    en_records: Iterable[dict[str, Any]] | None = None,
    accents_text: str | None = None,
    jp_path: Path | None = None,
    zh_path: Path | None = None,
    en_path: Path | None = None,
    accents_path: Path | None = None,
    jmdict_path: Path | None = None,
    jmdict_words: Iterable[dict[str, Any]] | None = None,
    tatoeba_jpn_cmn_pairs: Iterable[tuple[str, str]] | None = None,
    tatoeba_jpn_eng_pairs: Iterable[tuple[str, str]] | None = None,
    tatoeba_jpn_path: Path | None = None,
    tatoeba_cmn_path: Path | None = None,
    tatoeba_eng_path: Path | None = None,
    tatoeba_jpn_cmn_links_path: Path | None = None,
    tatoeba_jpn_eng_links_path: Path | None = None,
    warnings: list[str] | None = None,
) -> dict[str, int]:
    """Build the unified Schema v3 Japanese dictionary and return its stats."""
    if warnings is None:
        warnings = []
    if jp_records is None and jp_path is None:
        raise ValueError("jp_records or jp_path is required")

    accents = _load_accents(accents_text, accents_path, warnings)
    base_by_headword: dict[str, dict[str, Any]] = {}
    for record in _iter_input_records(jp_records, jp_path):
        _merge_jp_record(base_by_headword, record)

    zh_iter = _iter_input_records(zh_records, zh_path)
    zh_entries = _load_zh_entries(zh_iter)
    _merge_zh_into_base(base_by_headword, zh_entries)
    _resolve_kanji_stubs(base_by_headword)

    conn = open_build_db(Path(db_path))
    try:
        _insert_base_entries(conn, base_by_headword, accents)
        create_indexes(conn)

        en_iter = _iter_input_records(en_records, en_path)
        _enrich_en_records(conn, en_iter, accents)

        jmdict_iter = _iter_jmdict_words(jmdict_words, jmdict_path)
        _enrich_jmdict(conn, jmdict_iter, accents)

        cmn_pairs = tatoeba_jpn_cmn_pairs
        if (
            cmn_pairs is None
            and tatoeba_jpn_path is not None
            and tatoeba_cmn_path is not None
            and tatoeba_jpn_cmn_links_path is not None
        ):
            try:
                cmn_pairs = load_tatoeba_bilingual(
                    Path(tatoeba_jpn_path),
                    Path(tatoeba_cmn_path),
                    Path(tatoeba_jpn_cmn_links_path),
                    max_len=120,
                )
            except Exception as exc:
                warnings.append(f"Tatoeba jpn-cmn 加载失败（{exc}）")

        eng_pairs = tatoeba_jpn_eng_pairs
        if (
            eng_pairs is None
            and tatoeba_jpn_path is not None
            and tatoeba_eng_path is not None
            and tatoeba_jpn_eng_links_path is not None
        ):
            try:
                eng_pairs = load_tatoeba_bilingual(
                    Path(tatoeba_jpn_path),
                    Path(tatoeba_eng_path),
                    Path(tatoeba_jpn_eng_links_path),
                    max_len=120,
                )
            except Exception as exc:
                warnings.append(f"Tatoeba jpn-eng 加载失败（{exc}）")

        _apply_tatoeba_examples(conn, _JA_ZH_LABEL, cmn_pairs)
        _apply_tatoeba_examples(conn, _JA_EN_LABEL, eng_pairs)

        entry_count, phrase_count, example_entries = _normalize_final_db(
            conn, accents
        )
        finalize_db(
            conn,
            "ja",
            entry_count,
            JA_SOURCES_DESC,
            phrase_count=phrase_count,
            example_entries=example_entries,
            warnings=warnings,
        )
        return {
            "entry_count": entry_count,
            "phrase_count": phrase_count,
            "example_entries": example_entries,
        }
    finally:
        conn.close()
