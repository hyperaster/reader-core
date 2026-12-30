"""Build the Schema v3 Chinese offline dictionary (dict_zh.db).

Sources: chinese-xinhua (word/ci/idiom), Kaikki Chinese and zhwiktionary,
CC-CEDICT pinyin/script mapping, and Tatoeba cmn-eng examples.
"""
from __future__ import annotations

import gzip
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
    extract_domain_tag,
    finalize_db,
    iter_json_array,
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

ZH_SOURCE_URLS: dict[str, str] = {
    "word": (
        "https://github.com/pwxcoo/chinese-xinhua/raw/master/data/word.json"
    ),
    "ci": (
        "https://github.com/pwxcoo/chinese-xinhua/raw/master/data/ci.json"
    ),
    "idiom": (
        "https://github.com/pwxcoo/chinese-xinhua/raw/master/data/idiom.json"
    ),
    "en_zh_wiki": (
        "https://kaikki.org/dictionary/Chinese/"
        "kaikki.org-dictionary-Chinese.jsonl.gz"
    ),
    "zh_wiki": (
        "https://kaikki.org/zhwiktionary/%E6%B1%89%E8%AF%AD/"
        "kaikki.org-dictionary-%E6%B1%89%E8%AF%AD.jsonl.gz"
    ),
    "cedict": (
        "https://www.mdbg.net/chinese/export/cedict/"
        "cedict_1_0_ts_utf-8_mdbg.txt.gz"
    ),
    "tatoeba_cmn": (
        "https://downloads.tatoeba.org/exports/per_language/cmn/"
        "cmn_sentences.tsv.bz2"
    ),
    "tatoeba_eng": (
        "https://downloads.tatoeba.org/exports/per_language/eng/"
        "eng_sentences.tsv.bz2"
    ),
    "tatoeba_links": (
        "https://downloads.tatoeba.org/exports/per_language/cmn/"
        "cmn-eng_links.tsv.bz2"
    ),
}

ZH_SOURCES_DESC = "chinese-xinhua + Kaikki Chinese + CC-CEDICT + Tatoeba"

_ZH_SOURCE_NAMES: dict[str, str] = {
    "word": "word.json",
    "ci": "ci.json",
    "idiom": "idiom.json",
    "en_zh_wiki": "kaikki_enwiktionary_zh.jsonl.gz",
    "zh_wiki": "kaikki_zhwiktionary_zh.jsonl.gz",
    "cedict": "cedict_1_0_ts_utf-8_mdbg.txt.gz",
    "tatoeba_cmn": "cmn_sentences.tsv.bz2",
    "tatoeba_eng": "eng_sentences.tsv.bz2",
    "tatoeba_links": "cmn-eng_links.tsv.bz2",
}

_ZH_SOURCE_LABELS: dict[str, str] = {
    "en_zh_wiki": "Kaikki Chinese (English Wiktionary)",
    "zh_wiki": "Kaikki zhwiktionary 汉语",
    "cedict": "CC-CEDICT",
    "tatoeba_cmn": "Tatoeba cmn 句子",
    "tatoeba_eng": "Tatoeba eng 句子",
    "tatoeba_links": "Tatoeba cmn-eng 链接",
}

_REQUIRED_SOURCES = ("word", "ci", "idiom")
_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
_LATIN_RE = re.compile(r"[A-Za-z]")
_PINYIN_LATIN_RE = re.compile(r"[A-Za-z\u00c0-\u024f]")
_SEPARATOR_RE = re.compile(r"^[─━—–\-_=·\s]+$")
_GARBLED_HEX_RE = re.compile(
    r"(?:[0-9a-f]{4}[＊*]?)+[０-９Ａ-Ｚａ-ｚ]"
)
_WORD_HEADER_RE = re.compile(
    r"^(?P<word>.+?)(?:[（(](?P<alt>[^）)]+)[）)])?\s*"
    r"(?P<pinyin>[a-zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜüɡ]+)"
    r"(?P<tail>.*)$"
)
_WORD_HEADER_CACHE: dict[str, re.Pattern[str]] = {}


def download_zh_sources(
    work_dir: Path,
) -> tuple[dict[str, Path | None], list[str]]:
    """Download all ZH dictionary sources, skipping optionals safely."""
    work_dir = Path(work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    result: dict[str, Path | None] = {
        name: None for name in ZH_SOURCE_URLS
    }
    warnings: list[str] = []

    for name in _REQUIRED_SOURCES:
        dst = work_dir / _ZH_SOURCE_NAMES[name]
        try:
            if download_url(ZH_SOURCE_URLS[name], dst) is False:
                raise RuntimeError("download_url returned False")
            result[name] = dst
        except Exception as exc:
            raise RuntimeError(
                f"必需的中文词典源 {name} 下载失败: {exc}"
            ) from exc

    for name, label in _ZH_SOURCE_LABELS.items():
        dst = work_dir / _ZH_SOURCE_NAMES[name]
        try:
            if download_url(ZH_SOURCE_URLS[name], dst) is False:
                raise RuntimeError("download_url returned False")
            result[name] = dst
        except Exception as exc:
            warnings.append(f"已跳过 {label}（{exc}）")
    return result, warnings


def _clean_ocr(text: str) -> str:
    value = clean_text(text)
    if not value:
        return ""
    value = value.replace("\u200b", "").replace("\ufeff", "")
    value = value.replace("ɡ", "g").replace("~", "～")
    value = value.translate(str.maketrans({
        "﹐": "，", "﹑": "、", "﹒": "。", "﹔": "；",
        "﹕": "：", "﹖": "？", "﹗": "！",
    }))
    value = re.sub(r"(?<=[\u3400-\u4dbf\u4e00-\u9fff]),", "，", value)
    value = re.sub(r"(?<=[\u3400-\u4dbf\u4e00-\u9fff]);", "；", value)
    value = _GARBLED_HEX_RE.sub("", value)
    replacements = {
        "◇": "；", "∷": "；", "∮": "；", "♂": "；", "╠": "；",
        "∪": "、", "ㄧ": "｜", "丨": "｜", "‖": "；", "∥": "；",
    }
    for old, new in replacements.items():
        value = value.replace(old, new)
    value = re.sub(r"；{2,}", "；", value)
    return value.strip()


def _fix_unpaired_quotes(text: str) -> str:
    """Remove unmatched quote marks while preserving balanced pairs."""
    value = clean_text(text)
    if not value:
        return ""
    pairs = (("“", "”"), ("‘", "’"), ("「", "」"), ("『", "』"), ('"', '"'))
    remove: set[int] = set()
    for opening, closing in pairs:
        stack: list[int] = []
        for index, char in enumerate(value):
            if char == opening:
                stack.append(index)
            elif char == closing:
                if stack:
                    stack.pop()
                else:
                    remove.add(index)
        remove.update(stack)
    if not remove:
        return value
    return "".join(
        char for index, char in enumerate(value) if index not in remove
    ).strip()


def _clean_pinyin(value: Any) -> str:
    text = unicodedata.normalize("NFKC", clean_text(value))
    text = text.replace("ɡ", "g").strip("[]（）()")
    text = re.sub(r"[-‐‑–—]+", " ", text)
    text = " ".join(text.split())
    if not text or not _PINYIN_LATIN_RE.search(text):
        return ""
    if not re.fullmatch(r"[A-Za-z\u00c0-\u024f·'’ ]+", text):
        return ""
    return text


_TONE_MARKS: dict[str, str] = {
    "a": "āáǎà",
    "e": "ēéěè",
    "i": "īíǐì",
    "o": "ōóǒò",
    "u": "ūúǔù",
    "ü": "ǖǘǚǜ",
}
_CEDICT_LINE_RE = re.compile(
    r"^(?P<trad>\S+)\s+(?P<simp>\S+)\s+"
    r"\[(?P<pinyin>[^\]]+)\]\s+/(?P<gloss>.*)/\s*$"
)


def _tone_mark_syllable(token: str) -> str:
    match = re.fullmatch(r"(?P<body>[A-Za-züÜ:]+)(?P<tone>[0-5])", token)
    if not match:
        return token.replace("u:", "ü").replace("v", "ü").replace("V", "Ü")
    body = match.group("body")
    tone = int(match.group("tone"))
    body = body.replace("u:", "ü").replace("U:", "Ü")
    body = body.replace("v", "ü").replace("V", "Ü")
    if tone <= 0 or tone >= 5:
        return body
    lower = body.lower()
    if "a" in lower:
        index = lower.index("a")
    elif "e" in lower:
        index = lower.index("e")
    elif "o" in lower:
        index = lower.index("o")
    else:
        indexes = [lower.rfind(v) for v in ("i", "u", "ü") if v in lower]
        index = max(indexes) if indexes else -1
    if index < 0:
        return body
    vowel = lower[index]
    marked = _TONE_MARKS[vowel][tone - 1]
    if body[index].isupper():
        marked = marked.upper()
    return body[:index] + marked + body[index + 1:]


def _numbered_pinyin_to_marks(value: str) -> str:
    parts = clean_text(value).split()
    converted: list[str] = []
    for token in parts:
        converted.append(_tone_mark_syllable(token))
    return _clean_pinyin(" ".join(converted))


def _iter_text_lines(
    path: Path | None, lines: Iterable[str] | None
) -> Iterator[str]:
    if lines is not None:
        for line in lines:
            yield str(line or "").rstrip("\r\n")
        return
    if path is None:
        return
    source = Path(path)
    with source.open("rb") as probe:
        compressed = probe.read(2) == b"\x1f\x8b"
    opener = gzip.open if compressed else open
    with opener(source, "rt", encoding="utf-8", errors="replace") as handle:
        for raw_line in handle:
            yield raw_line.rstrip("\r\n")


def load_cedict(
    path: Path | None = None,
    *,
    lines: Iterable[str] | None = None,
) -> tuple[dict[str, str], dict[str, str]]:
    """Load CC-CEDICT into pinyin and traditional->simplified maps."""
    pinyin_map: dict[str, str] = {}
    trad_to_simp: dict[str, str] = {}
    for raw_line in _iter_text_lines(path, lines):
        line = raw_line.lstrip("\ufeff").strip()
        if not line or line.startswith("#"):
            continue
        match = _CEDICT_LINE_RE.match(line)
        if not match:
            continue
        trad = clean_text(match.group("trad"))
        simp = clean_text(match.group("simp"))
        if not trad or not simp:
            continue
        reading = _numbered_pinyin_to_marks(match.group("pinyin"))
        if reading:
            for key in (simp, trad):
                current = pinyin_map.get(key)
                if not current or (reading.islower() and not current.islower()):
                    pinyin_map[key] = reading
        if trad != simp:
            trad_to_simp.setdefault(trad, simp)
    return pinyin_map, trad_to_simp


def _clean_ci_headword(value: Any) -> str:
    text = _clean_ocr(clean_text(value))
    match = re.search(r"[（(]([^）)]*)[）)]$", text)
    if match:
        inner = unicodedata.normalize("NFKC", match.group(1))
        if _LATIN_RE.search(inner):
            text = text[:match.start()].strip()
    return text


def _base_headword(value: str) -> str:
    text = _clean_ocr(clean_text(value))
    return re.sub(r"[（(][^）)]*[）)]$", "", text).strip()


def _word_header_re(headword: str) -> re.Pattern[str]:
    cached = _WORD_HEADER_CACHE.get(headword)
    if cached is not None:
        return cached
    pattern = re.compile(
        r"^" + re.escape(headword)
        + r"(?:[（(][^）)]+[）)])?\s*"
        + r"(?P<pinyin>[A-Za-z\u00c0-\u024fɡ]+)"
        + r"(?P<tail>.*)$"
    )
    _WORD_HEADER_CACHE[headword] = pattern
    return pattern


def _paren_balance(text: str) -> int:
    return (
        text.count("（") + text.count("(")
        - text.count("）") - text.count(")")
    )


def _join_split_word_headers(
    lines: list[str], headword: str
) -> list[str]:
    """Rejoin modern headword+form+pinyin headers broken across lines."""
    if not headword:
        return lines
    prefix_re = re.compile(r"^" + re.escape(headword) + r"[（(]")
    fragment_re = re.compile(
        r"^" + re.escape(headword)
        + r"(?:[、，,]\s*|[（(][^）)]*[）)][、，,]?)$"
    )
    header_re = _word_header_re(headword)
    out: list[str] = []
    index = 0
    total = len(lines)
    while index < total:
        line = lines[index]
        if (
            prefix_re.match(line) and _paren_balance(line) > 0
        ) or fragment_re.match(line):
            merged = line
            next_index = index + 1
            accepted: str | None = None
            while next_index < total and next_index <= index + 8:
                candidate = lines[next_index]
                if header_re.match(candidate):
                    break
                if (
                    len(candidate) > 32
                    or any(char in candidate for char in "。！？～")
                ):
                    break
                merged += candidate
                if _paren_balance(merged) < 0:
                    break
                if header_re.match(merged):
                    accepted = merged
                    break
                if _paren_balance(merged) == 0:
                    trailing = re.search(
                        r"(?P<pinyin>[A-Za-z\u00c0-\u024fɡ]+)\s*$",
                        merged,
                    )
                    if trailing is not None:
                        body = merged[:trailing.start()].strip()
                        if body.startswith(headword):
                            variants = "".join(
                                char for char in body[len(headword):]
                                if _CJK_RE.match(char)
                            )
                            if variants:
                                accepted = (
                                    f"{headword}（{variants}）"
                                    f"{trailing.group('pinyin')}"
                                )
                                break
                next_index += 1
            if accepted is not None:
                out.append(accepted)
                index = next_index + 1
                continue
        out.append(line)
        index += 1
    return out


def _prepare_lines(explanation: str, headword: str = "") -> list[str]:
    raw_lines = clean_text(explanation).splitlines()
    cleaned_lines = [
        cleaned
        for cleaned in (_clean_ocr(raw_line) for raw_line in raw_lines)
        if cleaned
    ]
    if headword:
        cleaned_lines = _join_split_word_headers(
            cleaned_lines, headword
        )
    joined: list[str] = []
    pending = ""
    header_re = _word_header_re(headword) if headword else None
    for line in cleaned_lines:
        if pending:
            is_boundary = bool(
                (header_re and header_re.match(line))
                or _BARE_STUB_RE.fullmatch(line)
                or _NUMBERED_LINE_RE.match(line)
            )
            if is_boundary:
                joined.append(pending)
                pending = ""
            else:
                line = pending + line
                pending = ""
        if _paren_balance(line) > 0:
            pending = line
            continue
        joined.append(line)
    if pending:
        joined.append(pending)
    return [
        line for line in joined
        if line and not _SEPARATOR_RE.fullmatch(line)
    ]


def _split_marked_items(text: str) -> list[str]:
    """Split inline ⒈/①/1. sense markers into individual raw strings."""
    value = _clean_ocr(text)
    if not value:
        return []
    circled = re.split(
        r"(?=[\u2460-\u2473\u2474-\u2487\u2488-\u249b])", value
    )
    out: list[str] = []
    inline_number = re.compile(
        r"(?<=[\s。；;！？])(?=\d+[.．、](?!\d))"
    )
    for part in circled:
        for piece in inline_number.split(part):
            piece = piece.strip()
            if piece:
                out.append(piece)
    return out


_BARE_STUB_RE = re.compile(
    r"^(?:[\u2460-\u2473\u2474-\u2487\u2488-\u249b]|\d+)"
    r"(?:[.．、)）:：]?)$"
)
_BARE_SUBHEAD_RE = re.compile(r"^【[^】\r\n]{1,24}】$")

_GLOSS_ENDPOINTS = (
    "简称", "颜色", "实现", "动作", "动物", "矛盾", "题目", "转折",
    "当然", "变化", "习惯", "病名", "重点", "事故", "舒畅", "高兴",
    "呆板", "消息", "打开", "出来", "起始", "部分", "张开", "融化",
    "河流", "次数", "程度", "情况", "面子", "东西", "省", "市",
    "县", "河", "山", "人", "物", "事", "地", "称", "的",
)
_GLOSS_ENDPOINT_SET = frozenset(_GLOSS_ENDPOINTS)
_GLOSS_TRAILING_PUNCT = frozenset("。；;，,：:）)")
_CLAUSE_CUES = (
    "同志们", "大家", "人们", "我们", "你们", "他们", "她们", "咱们",
    "孩子们", "同学们", "考卷", "交通", "动作", "发生", "如果",
    "假如", "要是", "因为", "好久", "湖水", "社会", "队伍",
    "所以", "然而", "不要", "你", "我", "他", "她", "它", "这",
    "那", "此", "其", "该", "别", "请", "出",
)
_CLAUSE_CUES = tuple(sorted(_CLAUSE_CUES, key=len, reverse=True))
_SUBJECT_LIKE_CUES = frozenset({
    "同志们", "大家", "人们", "我们", "你们", "他们", "她们", "咱们",
    "孩子们", "同学们", "湖水", "社会", "队伍", "好久",
})
_DETERMINERS = frozenset("此该这那某各")
_COMPOUND_SUFFIXES: dict[str, frozenset[str]] = {
    "地": frozenset("面方区球点位上图址性"),
    "人": frozenset("民类生士员工口间们事物格品质群才性权体的"),
    "物": frozenset("质体品流理种件身"),
    "事": frozenset("情物件实业务故先后项态例"),
    "山": frozenset("脉地区峰水"),
    "称": frozenset("呼号谓赞誉"),
    "河": frozenset("湖流山汉口谷床畔边道水南北东西"),
}
_CUE_PREV_BLOCKS: dict[str, frozenset[str]] = {
    "其": frozenset("尤及与极更"),
    "该": frozenset("应"),
    "他": frozenset("其"),
    "别": frozenset("特分区别类性识差"),
    "请": frozenset("申邀恳提"),
    "出": frozenset("提指突发产演展做看听写说表反"),
}
_BAR_RE = re.compile(r"[｜|]+")
_SHORT_TILDE_SPLIT_RE = re.compile(r"[。；;]+")
_TRAILING_EXAMPLE_MARKERS = frozenset(
    "东西南北金银红黄蓝白黑青绿大小老新长短高低春夏秋冬中一"
    "山药盛贴丢"
)
_INLINE_DOMAIN_TAGS = (
    "古|喻|方|书|引|名|动|形|副|量|代|连|介|助|叹|拟|通|"
    "褒|贬|敬|谦|婉|俗|口|旧|新|姓|音|地|人|物|事|专|貌|"
    "语|方言|书面语|口语|贬义|褒义|敬辞|谦辞|婉辞"
)
_INLINE_DOMAIN_TAG_RE = re.compile(
    rf"(?:〈(?:{_INLINE_DOMAIN_TAGS})〉"
    rf"|<(?:{_INLINE_DOMAIN_TAGS})>"
    rf"|\[(?:{_INLINE_DOMAIN_TAGS})\]"
    rf"|【(?:{_INLINE_DOMAIN_TAGS})】)"
)


def _paren_depths(text: str) -> list[int]:
    """Return nesting depth before each character (for bracket-aware splits)."""
    depths = [0] * (len(text) + 1)
    depth = 0
    for index, char in enumerate(text):
        depths[index] = depth
        if char in "（(【[":
            depth += 1
        elif char in "）)】]":
            depth = max(0, depth - 1)
    depths[len(text)] = depth
    return depths


def _split_inline_domain_tags(text: str) -> list[str]:
    """Split inline 〈古〉/<方>/[书]/【喻】 markers outside brackets."""
    value = clean_text(text)
    if not value:
        return []
    depths = _paren_depths(value)
    cuts: list[int] = []
    index = 0
    while index < len(value):
        if depths[index] == 0 and value[index] in "〈<[【":
            match = _INLINE_DOMAIN_TAG_RE.match(value, index)
            if match:
                if index > 0:
                    cuts.append(index)
                index = match.end()
                continue
        index += 1
    if not cuts:
        return [value]
    pieces: list[str] = []
    previous = 0
    for cut in [*cuts, len(value)]:
        piece = value[previous:cut].strip()
        if piece:
            pieces.append(piece)
        previous = cut
    return pieces


def _iter_marked_pieces(line: str) -> Iterator[str]:
    for piece in _split_marked_items(line):
        cleaned = _clean_ocr(piece)
        if not cleaned:
            continue
        yield from _split_inline_domain_tags(cleaned)


def _ends_gloss(prefix: str) -> bool:
    text = prefix.rstrip()
    if len(text) < 2:
        return False
    return any(text.endswith(cue) for cue in _GLOSS_ENDPOINTS)


def _is_guarded_cue(cue: str, position: int, text: str) -> bool:
    if position <= 0:
        return False
    previous = text[position - 1]
    if len(cue) == 1 and cue in "人事地物" and previous in _DETERMINERS:
        return True
    blocked = _CUE_PREV_BLOCKS.get(cue)
    return bool(blocked and previous in blocked)


def _find_clause_cue(text: str) -> int | None:
    matches: list[tuple[int, int]] = []
    depths = _paren_depths(text)
    for cue in _CLAUSE_CUES:
        start = 0
        while True:
            index = text.find(cue, start)
            if index < 0:
                break
            start = index + 1
            if (
                index < 2
                or depths[index] > 0
                or _is_guarded_cue(cue, index, text)
            ):
                continue
            before = text[:index]
            before_stripped = before.rstrip()
            prefix_ok = _ends_gloss(before)
            if (
                not prefix_ok
                and cue in {"这", "那", "此", "该", "其"}
                and "、" in before
                and not before_stripped.endswith(("，", ",", "：", ":"))
                and len(before_stripped) >= 4
            ):
                prefix_ok = True
            if (
                not prefix_ok
                and cue == "它"
                and before_stripped.endswith(("，", ","))
                and len(before_stripped.rstrip("，, ")) >= 6
            ):
                prefix_ok = True
            if not prefix_ok and cue in _SUBJECT_LIKE_CUES:
                segment = re.split(
                    r"[；;。！？!?]", before_stripped
                )[-1].strip("，,：: ")
                if len(segment) >= 3 or (
                    len(segment) >= 2
                    and bool(re.search(r"[；;。]", before_stripped))
                ):
                    prefix_ok = True
            if not prefix_ok:
                continue
            matches.append((index, -len(cue)))
            break
    if not matches:
        return None
    matches.sort()
    return matches[0][0]


def _find_endpoint_split(text: str, *, allow_end: bool = True) -> int | None:
    best: int | None = None
    depths = _paren_depths(text)
    limit = len(text) if allow_end else len(text) - 1
    for cue in _GLOSS_ENDPOINTS:
        start = 0
        while True:
            index = text.find(cue, start)
            if index < 0:
                break
            start = index + 1
            end = index + len(cue)
            if end > limit:
                continue
            if depths[index] > 0:
                continue
            if len(cue) == 1 and index > 0:
                previous = text[index - 1]
                if cue in "人事地物" and previous in _DETERMINERS:
                    continue
            if cue == "的" and end < len(text):
                remainder = len(text) - end
                if remainder < 3 or remainder > 6:
                    continue
                if text[end] in "，,；;。：:":
                    continue
            elif cue == "的":
                continue
            if len(cue) > 1 and len(text) - end > 6:
                continue
            if len(cue) == 1:
                following = text[end] if end < len(text) else ""
                if following in _COMPOUND_SUFFIXES.get(cue, ()):
                    continue
                if following in "。；;，,：:":
                    continue
            if best is None or end > best:
                best = end
    return best


def _choose_split_before_gloss_end(
    prefix: str, *, default_to_end: bool
) -> int:
    if len(prefix.strip()) < 2:
        return len(prefix)
    cue_pos = _find_clause_cue(prefix)
    if cue_pos is not None and len(prefix[:cue_pos].strip()) >= 2:
        return cue_pos
    if (
        len(prefix) >= 3
        and prefix[-1] in _TRAILING_EXAMPLE_MARKERS
    ):
        endpoint = _find_endpoint_split(
            prefix[:-1], allow_end=True
        )
        if endpoint is not None and len(prefix[:endpoint].strip()) >= 2:
            return endpoint
        return len(prefix) - 1
    if _ends_gloss(prefix):
        return len(prefix)
    stripped = prefix.rstrip()
    if (
        stripped
        and stripped[-1] in _GLOSS_TRAILING_PUNCT
        and len(stripped) >= 3
    ):
        return len(stripped)
    endpoint = _find_endpoint_split(prefix)
    if endpoint is not None and len(prefix[:endpoint].strip()) >= 2:
        return endpoint
    if default_to_end:
        return len(prefix)
    return 0


def _normalize_tilde_example(text: str) -> str:
    value = clean_text(text)
    if not value:
        return ""
    pieces = [
        piece.strip().strip("。；;")
        for piece in _SHORT_TILDE_SPLIT_RE.split(value)
        if piece.strip().strip("。；;")
    ]
    if (
        len(pieces) > 1
        and all(len(piece) <= 12 and "～" in piece for piece in pieces)
    ):
        return " · ".join(pieces)
    return re.sub(r"\s*[。；;]+\s*(?=～)", " · ", value).strip()


def _has_meaningful_gloss(value: str) -> bool:
    """Reject punctuation-only or empty gloss leftovers."""
    text = clean_text(value)
    return bool(
        text and re.search(
            r"[A-Za-z0-9\u3400-\u4dbf\u4e00-\u9fff]", text
        )
    )


def _clean_bar_example(piece: str) -> str:
    return clean_text(piece).rstrip("。；; \t").strip()


def _split_bar_examples(
    text: str, headword: str
) -> tuple[str, list[dict[str, str]]]:
    parts = [
        piece.strip() for piece in _BAR_RE.split(text) if piece.strip()
    ]
    if len(parts) < 2:
        return text.strip(), []
    first = parts[0]
    base = _base_headword(headword)
    candidates: list[str] = []
    for candidate in (base, headword):
        if candidate and candidate not in candidates:
            candidates.append(candidate)
    occurrences: list[int] = []
    for candidate in candidates:
        start = 0
        while True:
            found = first.find(candidate, start)
            if found < 0:
                break
            occurrences.append(found)
            start = found + 1
    occurrences = sorted(set(occurrences), reverse=True)
    gloss = ""
    first_example = ""
    tail = parts[1:]
    matched = False
    for hw_index in occurrences:
        prefix = first[:hw_index]
        split = _choose_split_before_gloss_end(
            prefix, default_to_end=True
        )
        gloss_candidate = prefix[:split].strip().rstrip("，,；;：:。")
        if len(gloss_candidate) < 2:
            continue
        gloss = gloss_candidate
        first_example = (prefix[split:] + first[hw_index:]).strip()
        matched = True
        break
    if not matched:
        if "～" in first:
            gloss, first_senses = _split_glued_examples(
                first, headword, allow_bar=False
            )
            first_example = " · ".join(
                clean_text(example.get("text"))
                for example in first_senses
                if clean_text(example.get("text"))
            )
        else:
            gloss = first.strip()
    example_parts: list[str] = []
    for piece in [first_example, *tail]:
        cleaned_piece = _clean_bar_example(piece).lstrip(
            "。；;，,、：: \t"
        )
        if cleaned_piece:
            example_parts.append(cleaned_piece)
    examples: list[dict[str, str]] = []
    if example_parts:
        example_text = re.sub(
            r"\s*[。；;]+\s*(?=～)", " · ", " · ".join(example_parts)
        ).strip()
        examples.append({
            "text": example_text,
            "reading": "",
            "translation": "",
        })
    return gloss, examples


def _split_glued_examples(
    text: str, headword: str, *, allow_bar: bool = True
) -> tuple[str, list[dict[str, str]]]:
    value = _clean_ocr(text)
    if not value:
        return "", []
    value = value.replace("|", "｜")
    if allow_bar and "｜" in value:
        return _split_bar_examples(value, headword)
    if "～" not in value:
        return value.strip(), []
    first_tilde = value.find("～")
    prefix = value[:first_tilde]
    split = _choose_split_before_gloss_end(
        prefix, default_to_end=False
    )
    if split <= 0:
        if prefix.strip() and prefix.rstrip()[-1] in _TRAILING_EXAMPLE_MARKERS:
            split = len(prefix.rstrip()) - 1
        else:
            split = len(prefix.rstrip())
    gloss = prefix[:split].strip().rstrip("，,；;：:。")
    example = _normalize_tilde_example(
        value[split:].strip().lstrip("。；;，,、：: \t")
    )
    if len(gloss) < 2 or not example:
        return value.strip(), []
    return gloss, [{
        "text": example,
        "reading": "",
        "translation": "",
    }]


_ANCIENT_CITATION_RE = re.compile(
    r"(?:--+|—{1,2}|–{1,2})\s*"
    r"(?P<source>(?:[^《\n]{0,20})?《[^》]+》)(?P<tail>.*)$"
)
_CLASSICAL_CUE_RE = re.compile(
    r"(?:^\([^)]*(?:象形|会意|形声|指事))|^-?-?《|^(?:〈[^〉]+〉)|"
    r"^(?:同本义|又如|本义)"
)


def _is_bare_word_line(line: str, headword: str) -> bool:
    text = clean_text(line)
    if not text:
        return True
    if text == headword:
        return True
    return bool(
        re.fullmatch(
            re.escape(headword) + r"(?:[（(][^）)]*[）)])?〈[^〉]+〉",
            text,
        )
    )


def _drop_truncated_line(line: str) -> bool:
    text = clean_text(line)
    if not text:
        return True
    if text.endswith(("--", "—", "–")) or text.endswith(("《", "（", "(")):
        return True
    for marker in ("--《", "—《", "–《"):
        if marker in text and "》" not in text[text.find(marker):]:
            return True
    if text.count("(") > text.count(")"):
        tail = text.rsplit("(", 1)[-1].strip()
        if len(tail) < 4:
            return True
    if text.count("（") > text.count("）"):
        tail = text.rsplit("（", 1)[-1].strip()
        if len(tail) < 4:
            return True
    return False


def _add_classical_example(
    sense: dict[str, Any], text: str, source: str = ""
) -> None:
    cleaned = _fix_unpaired_quotes(clean_text(text)).strip()
    if not cleaned or len(cleaned) < 2:
        return
    examples = sense.setdefault("examples", [])
    if len(examples) >= MAX_EXAMPLES:
        return
    if any(example.get("text") == cleaned for example in examples):
        return
    examples.append({
        "text": cleaned,
        "reading": "",
        "translation": clean_text(source),
    })


def _line_looks_like_classical_example(line: str) -> bool:
    text = clean_text(line)
    if len(text) < 4 or text.startswith(("同本义", "本义", "又如")):
        return False
    return bool(re.search(r"[。！？]$", text))


def _parse_classical_lines(
    lines: Iterable[str], headword: str
) -> list[dict[str, Any]]:
    senses: list[dict[str, Any]] = []

    def new_sense(gloss: str) -> dict[str, Any] | None:
        if len(senses) >= 8:
            return None
        cleaned = _fix_unpaired_quotes(_clean_ocr(gloss))
        cleaned = cleaned.lstrip("《").strip() if (
            cleaned.startswith("《") and "》" not in cleaned
        ) else cleaned
        if len(cleaned) < 2 or not _has_meaningful_gloss(cleaned):
            return None
        sense: dict[str, Any] = {"gloss": cleaned, "examples": []}
        senses.append(sense)
        return sense

    current: dict[str, Any] | None = None
    for raw_line in lines:
        line = _fix_unpaired_quotes(_clean_ocr(raw_line))
        if not line or _is_bare_word_line(line, headword):
            continue
        if _drop_truncated_line(line):
            continue
        if line.startswith(("又如", "另见")):
            continue
        citation = _ANCIENT_CITATION_RE.search(line)
        if citation is not None:
            prefix = line[:citation.start()].strip()
            if prefix.startswith("《") and "》" not in prefix:
                prefix = prefix.lstrip("《").strip()
            if current is not None and prefix and len(prefix) >= 2:
                _add_classical_example(
                    current, prefix, citation.group("source")
                )
            continue
        if current is not None and _line_looks_like_classical_example(line):
            _add_classical_example(current, line)
            continue
        if line.startswith("(") and ")" not in line:
            continue
        created = new_sense(line)
        if created is not None:
            current = created
    return senses


def _has_classical_cue(line: str) -> bool:
    text = clean_text(line)
    if not text:
        return False
    if "--《" in text or "—《" in text or "–《" in text:
        return True
    if text.startswith(("(象形", "(会意", "(形声", "(指事")):
        return True
    if text.startswith(("〈名〉", "〈动〉", "〈形〉", "同本义", "又如", "本义")):
        return True
    return False


def _parse_modern_word_lines(
    lines: Iterable[str], headword: str, default_pinyin: str
) -> list[dict[str, Any]]:
    senses: list[dict[str, Any]] = []
    default_reading = _clean_pinyin(default_pinyin)
    current_reading = default_reading
    header_re = _word_header_re(headword)
    for raw_line in lines:
        line = _clean_ocr(raw_line)
        if not line or _SEPARATOR_RE.fullmatch(line):
            continue
        if _is_bare_word_line(line, headword):
            continue
        if _BARE_STUB_RE.fullmatch(line) or _BARE_SUBHEAD_RE.fullmatch(line):
            continue
        reading = current_reading
        match = header_re.match(line)
        if match and _clean_pinyin(match.group("pinyin")):
            reading = _clean_pinyin(match.group("pinyin"))
            current_reading = reading
            line = match.group("tail").strip()
            if not line:
                continue
        if not line or _BARE_STUB_RE.fullmatch(line):
            continue
        for piece in _iter_marked_pieces(line):
            piece = _clean_ocr(piece)
            if not piece or _BARE_STUB_RE.fullmatch(piece):
                continue
            item = strip_leading_numbering(piece)
            item = _fix_unpaired_quotes(_clean_ocr(item))
            item = strip_leading_numbering(item)
            if not item or _BARE_STUB_RE.fullmatch(item):
                continue
            domain, gloss = extract_domain_tag(item)
            if not gloss:
                continue
            gloss, examples = _split_glued_examples(
                gloss, headword, allow_bar=True
            )
            if not _has_meaningful_gloss(gloss):
                continue
            if (
                reading
                and default_reading
                and reading.casefold() != default_reading.casefold()
            ):
                tag = f"[{reading}]"
                domain = f"{tag} {domain}".strip()
            sense: dict[str, Any] = {
                "gloss": gloss,
                "examples": examples,
            }
            if domain:
                sense["domain"] = domain
            senses.append(sense)
    return dedupe_senses(senses)


_NUMBERED_LINE_RE = re.compile(
    r"^(?:[\u2460-\u2473\u2474-\u2487\u2488-\u249b]"
    r"|\d+[.．、)）])"
)


def parse_xinhua_word(
    headword: str, explanation: str, default_pinyin: str
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Parse a chinese-xinhua word row into modern and classical senses."""
    headword = clean_text(headword)
    lines = _prepare_lines(explanation, headword)
    if not headword or not lines:
        return [], []
    header_re = _word_header_re(headword)
    boundary: int | None = None
    for index, line in enumerate(lines):
        header_match = header_re.match(line)
        if header_match and _clean_pinyin(header_match.group("pinyin")):
            boundary = index
            break
        if _NUMBERED_LINE_RE.match(line):
            boundary = index
            break
    if boundary is not None:
        classical_lines = lines[:boundary]
        modern_lines = lines[boundary:]
        classical_senses = _parse_classical_lines(
            classical_lines, headword
        )
        modern_senses = _parse_modern_word_lines(
            modern_lines, headword, default_pinyin
        )
    else:
        non_bare = [
            line for line in lines if not _is_bare_word_line(line, headword)
        ]
        has_cues = any(_has_classical_cue(line) for line in non_bare)
        modern_start: int | None = None
        if has_cues:
            for index, line in enumerate(lines):
                if _is_bare_word_line(line, headword):
                    continue
                if _NUMBERED_LINE_RE.match(line) or (
                    "～" in line and "--《" not in line
                ):
                    modern_start = index
                    break
        if not has_cues:
            classical_lines = []
            modern_lines = lines
        elif modern_start is None:
            classical_lines = lines
            modern_lines = []
        else:
            classical_lines = lines[:modern_start]
            modern_lines = lines[modern_start:]
        classical_senses = _parse_classical_lines(
            classical_lines, headword
        )
        modern_senses = _parse_modern_word_lines(
            modern_lines, headword, default_pinyin
        )
    if not modern_senses and not classical_senses:
        fallback: list[dict[str, Any]] = []
        for line in lines:
            if _is_bare_word_line(line, headword) or _drop_truncated_line(line):
                continue
            item = strip_leading_numbering(_clean_ocr(line))
            item = _fix_unpaired_quotes(item)
            domain, item = extract_domain_tag(item)
            gloss, examples = _split_glued_examples(
                item, headword, allow_bar=True
            )
            if _has_meaningful_gloss(gloss):
                sense: dict[str, Any] = {
                    "gloss": gloss,
                    "examples": examples,
                }
                if domain:
                    sense["domain"] = domain
                fallback.append(sense)
        modern_senses = dedupe_senses(fallback)
    return modern_senses, dedupe_senses(classical_senses)


_SELF_REF_RE = re.compile(
    r'^见\s*[“"\'‘「]?\s*(?P<target>[^”"\'’。；」』\n]+?)\s*'
    r'[”"\'’」』]?\s*[。；;]?$'
)
_BOGUS_IDIOM_EXAMPLES = frozenset({
    "", "无", "暂无", "-", "--", "—", "none", "n/a", "null",
})


def _is_self_reference(item: str, headword: str) -> bool:
    match = _SELF_REF_RE.match(item.strip())
    if not match:
        return False
    target = _fix_unpaired_quotes(
        match.group("target").strip().strip("“”\"'‘’「」『』")
    )
    target = strip_leading_numbering(target).strip("。；; ")
    base = _base_headword(headword)
    return bool(target) and target in {headword, base}


def parse_xinhua_ci(
    headword: str, explanation: str
) -> list[dict[str, Any]]:
    """Parse a chinese-xinhua ci row into clean modern senses."""
    headword = _clean_ci_headword(headword)
    if not headword:
        return []
    base = _base_headword(headword) or headword
    raw_lines = _prepare_lines(explanation, headword)
    items: list[str] = []
    for line in raw_lines:
        items.extend(_iter_marked_pieces(line))
    senses: list[dict[str, Any]] = []
    for raw_item in items:
        item = _clean_ocr(raw_item)
        if not item or _BARE_STUB_RE.fullmatch(item):
            continue
        item = strip_leading_numbering(item)
        item = _fix_unpaired_quotes(_clean_ocr(item))
        item = strip_leading_numbering(item)
        if not item or _BARE_STUB_RE.fullmatch(item):
            continue
        if _is_self_reference(item, base):
            continue
        domain, gloss = extract_domain_tag(item)
        if not gloss:
            continue
        gloss, examples = _split_glued_examples(
            gloss, base, allow_bar=True
        )
        if not _has_meaningful_gloss(gloss):
            continue
        sense: dict[str, Any] = {
            "gloss": gloss,
            "examples": examples,
        }
        if domain:
            sense["domain"] = domain
        senses.append(sense)
    return dedupe_senses(senses)


_TRAILING_CITATION_RE = re.compile(
    r"(?:★|——+|--+)\s*"
    r"(?P<source>(?:[^《\n]{0,24})?《[^》]+》[^。！？\n]*)"
    r"\s*$"
)
_BOOK_SOURCE_RE = re.compile(r"(?P<source>[^《\n]{0,24}?《[^》]+》)")


def _is_bogus_example_text(value: str) -> bool:
    text = clean_text(value).strip("。；; \t").casefold()
    return text in _BOGUS_IDIOM_EXAMPLES


def _clean_citation_source(value: str) -> str:
    return clean_text(value).strip().rstrip("。；;，, ")


def _idiom_example_from_raw(
    example: str,
) -> dict[str, str] | None:
    text = _fix_unpaired_quotes(_clean_ocr(example))
    if _is_bogus_example_text(text):
        return None
    translation = ""
    match = _TRAILING_CITATION_RE.search(text)
    if match is not None:
        prefix = text[:match.start()].strip()
        source = _clean_citation_source(match.group("source"))
        if prefix and len(prefix) >= 2:
            text = prefix
            translation = source
        else:
            return None
    if _is_bogus_example_text(text) or len(text) < 2:
        return None
    text = _normalize_tilde_example(text)
    return {
        "text": clean_text(text),
        "reading": "",
        "translation": translation,
    }


def _idiom_example_from_derivation(
    derivation: str,
) -> dict[str, str] | None:
    text = _fix_unpaired_quotes(_clean_ocr(derivation))
    if not text:
        return None
    source_match = _BOOK_SOURCE_RE.search(text)
    if source_match is None:
        return None
    source = _clean_citation_source(source_match.group("source"))
    tail = text[source_match.end():].strip().lstrip("：:，,。；; ")
    if not tail or len(tail) < 4:
        return None
    end_match = re.search(r"[。！？]", tail)
    if end_match is not None:
        tail = tail[:end_match.end()]
    tail = tail.strip().lstrip("“”\"'‘’ ")
    if _is_bogus_example_text(tail) or len(tail) < 4:
        return None
    tail = _normalize_tilde_example(tail)
    return {
        "text": clean_text(tail),
        "reading": "",
        "translation": source,
    }


def parse_xinhua_idiom(
    headword: str,
    explanation: str,
    example: str,
    derivation: str = "",
) -> list[dict[str, Any]]:
    """Parse a chinese-xinhua idiom row into clean idiom senses."""
    headword = clean_text(headword)
    if not headword:
        return []
    senses: list[dict[str, Any]] = []
    items: list[str] = []
    for line in _prepare_lines(explanation, headword):
        items.extend(_iter_marked_pieces(line))
    for raw_item in items:
        item = _clean_ocr(raw_item)
        if not item or _BARE_STUB_RE.fullmatch(item):
            continue
        item = strip_leading_numbering(item)
        item = _fix_unpaired_quotes(_clean_ocr(item))
        item = strip_leading_numbering(item)
        if not item:
            continue
        domain, gloss = extract_domain_tag(item)
        if not _has_meaningful_gloss(gloss):
            continue
        sense: dict[str, Any] = {"gloss": gloss.strip(), "examples": []}
        if domain:
            sense["domain"] = domain
        senses.append(sense)
    if not senses:
        return []
    structured = _idiom_example_from_raw(example)
    if structured is None:
        structured = _idiom_example_from_derivation(derivation)
    if structured is not None:
        senses[0]["examples"] = [structured]
    return dedupe_senses(senses)


_KAIKKI_ZH_LANG_CODES = frozenset({"zh", "zho", "chi"})
_DIALECT_TAG_RE = re.compile(
    r"(?:cantonese|hakka|hokkien|min[- ]?(?:nan|dong|bei|zhong)|"
    r"teochew|hainanese|shanghainese|sichuanese|wugan|dungan|"
    r"pinghua|taiwanese|hong[- ]kong|macau|malaysian|singaporean|"
    r"客家|粵語|粤语|閩南|闽南|潮州|上海話|上海话|四川話|四川话)"
)
_STANDARD_ZH_TAG_RE = re.compile(
    r"(?:mandarin|standard[- ]chinese|standard[- ]mandarin|"
    r"putonghua|guoyu|國語|国语|普通话)"
)
_SIMPLE_SCRIPT_TAG_RE = re.compile(
    r"(?:simplified(?:-chinese)?|简体|簡體)"
)
_TRAD_SCRIPT_TAG_RE = re.compile(
    r"(?:traditional(?:-chinese)?|繁体|繁體)"
)
_SKIP_SCRIPT_TAG_RE = re.compile(r"(?:alternative|second[- ]round)")
_NON_HANYU_SOUND_RE = re.compile(
    r"(?:bopomofo|ipa|wade|yale|tongyong|gwoyeu|palladius|cyrillic|"
    r"jyutping|hagfa|phak[- ]fa|wugniu|minidict|dongan|cantonese|"
    r"hakka|hokkien|min[- ](?:nan|dong|bei|zhong)|teochew|taishanese|"
    r"puxian|wugan|shanghainese|sinological)"
)


def _norm_tag(value: Any) -> str:
    return re.sub(
        r"[\s_\u2010-\u2015]+", "-", clean_text(value).casefold()
    ).strip("-")


def _record_tag_list(record: dict[str, Any]) -> list[str]:
    tags: list[str] = []
    def add_item_tags(item: Any) -> None:
        if not isinstance(item, dict):
            return
        for key in ("tags", "raw_tags"):
            tags.extend(
                _norm_tag(tag)
                for tag in (item.get(key) or [])
                if clean_text(tag)
            )

    for field in ("sounds", "senses"):
        for item in record.get(field) or []:
            add_item_tags(item)
            if isinstance(item, dict) and field == "senses":
                for example in item.get("examples") or []:
                    add_item_tags(example)
    for key in ("tags", "raw_tags"):
        tags.extend(
            _norm_tag(tag) for tag in (record.get(key) or [])
            if clean_text(tag)
        )
    return tags


def _is_chinese_record(record: dict[str, Any]) -> bool:
    if not isinstance(record, dict):
        return False
    lang_code = clean_text(record.get("lang_code")).casefold()
    if lang_code not in _KAIKKI_ZH_LANG_CODES:
        return False
    found_dialect = False
    for normalized in _record_tag_list(record):
        if not normalized:
            continue
        if _STANDARD_ZH_TAG_RE.search(normalized):
            return True
        if _DIALECT_TAG_RE.search(normalized):
            found_dialect = True
    return not found_dialect


def _record_has_raw_examples(record: dict[str, Any]) -> bool:
    for sense in record.get("senses") or []:
        if (
            isinstance(sense, dict)
            and isinstance(sense.get("examples"), list)
            and sense.get("examples")
        ):
            return True
    return False


def _clean_kaikki_pinyin(value: Any) -> str:
    raw = clean_text(value)
    if not raw:
        return ""
    raw = re.sub(r"\s*[\(（][^）)]*[\)）]\s*", " ", raw)
    raw = raw.strip("“”\"'‘’ ")
    return _clean_pinyin(raw)


def _clean_example_reading(value: Any) -> str:
    """Keep sentence-length Mandarin readings that contain punctuation."""
    raw = clean_text(value)
    if not raw:
        return ""
    short = _clean_kaikki_pinyin(raw)
    if short:
        return short
    text = unicodedata.normalize("NFKC", raw)
    text = text.replace("ɡ", "g")
    text = re.sub(r"\s*[\(（][^）)]*[\)）]\s*", " ", text)
    text = text.strip("“”\"'‘’ ")
    text = re.sub(r"[-‐‑–—]+", " ", text)
    text = " ".join(text.split())
    if not _PINYIN_LATIN_RE.search(text):
        return ""
    if not re.fullmatch(
        r"[A-Za-z0-9\u00c0-\u024f ·'’.,;:!?，。；：！？、]+",
        text,
    ):
        return ""
    return text


def _extract_mandarin_pinyin(record: dict[str, Any]) -> str:
    """Pick the best Mandarin Pinyin reading from a Kaikki record."""
    best = ""
    best_priority = 99
    for sound in record.get("sounds") or []:
        if not isinstance(sound, dict):
            continue
        tags = {
            _norm_tag(tag)
            for key in ("tags", "raw_tags")
            for tag in (sound.get(key) or [])
            if clean_text(tag)
        }
        if any(_NON_HANYU_SOUND_RE.search(tag) for tag in tags):
            continue
        standard = bool(tags & {"standard-chinese", "mandarin"}) or any(
            _STANDARD_ZH_TAG_RE.search(tag) for tag in tags
        )
        has_pinyin = "pinyin" in tags
        if not standard and not has_pinyin:
            continue
        if not has_pinyin and not any("mandarin" in tag for tag in tags):
            continue
        raw_value = (
            sound.get("zh_pron") or sound.get("zh-pron")
            or sound.get("other") or sound.get("roman") or ""
        )
        value = _clean_kaikki_pinyin(raw_value)
        if not value:
            continue
        has_std = "standard-chinese" in tags
        priority = (
            0 if has_std and has_pinyin else
            1 if has_pinyin and any("mandarin" in t for t in tags) else
            2 if has_std else 3
        )
        if priority < best_priority:
            best, best_priority = value, priority
    return best


def _extract_record_pos(record: dict[str, Any], headword: str) -> str:
    pos = normalize_pos(record.get("pos"), headword)
    if pos:
        return pos
    for sense in record.get("senses") or []:
        if not isinstance(sense, dict):
            continue
        sense_pos = normalize_pos(sense.get("pos"), headword)
        if sense_pos:
            return sense_pos
    return ""


def _example_tags(raw: dict[str, Any]) -> list[str]:
    return [
        _norm_tag(tag)
        for key in ("tags", "raw_tags")
        for tag in (raw.get(key) or [])
        if clean_text(tag)
    ]


def _example_is_standard(raw: Any) -> bool:
    """Drop dialect-only or non-Mandarin-script example annotations."""
    if not isinstance(raw, dict):
        return False
    tags = _example_tags(raw)
    if any(_STANDARD_ZH_TAG_RE.search(tag) for tag in tags):
        return True
    return not any(
        _DIALECT_TAG_RE.search(tag) or _NON_HANYU_SOUND_RE.search(tag)
        for tag in tags
    )


def _example_priority(raw: dict[str, Any]) -> int:
    tags = _example_tags(raw)
    if any(_SIMPLE_SCRIPT_TAG_RE.search(tag) for tag in tags):
        return 0
    if any(_TRAD_SCRIPT_TAG_RE.search(tag) for tag in tags):
        return 2
    return 1


def _examples_from_raw(
    raw_examples: Iterable[Any],
) -> list[dict[str, str]]:
    retained: list[tuple[int, int, dict[str, Any], str]] = []
    for index, raw in enumerate(raw_examples or ()):
        if not _example_is_standard(raw):
            continue
        text = clean_text(raw.get("text") or raw.get("example"))
        if not text or not _CJK_RE.search(text):
            continue
        retained.append((_example_priority(raw), index, raw, text))
    retained.sort(key=lambda item: (item[0], item[1]))
    fallback_translations: dict[str, str] = {}
    for _, _, raw, text in retained:
        translation = clean_text(
            raw.get("translation") or raw.get("english") or ""
        )
        if translation:
            fallback_translations.setdefault(text, translation)
    examples: list[dict[str, str]] = []
    for _, _, raw, text in retained:
        reading = _clean_example_reading(
            raw.get("roman") or raw.get("reading") or ""
        )
        translation = clean_text(
            raw.get("translation") or raw.get("english") or ""
        )
        if not translation:
            translation = fallback_translations.get(text, "")
        examples.append({
            "text": text,
            "reading": reading,
            "translation": translation,
        })
    return clean_examples(examples, limit=MAX_EXAMPLES)


def _kaikki_examples(record: dict[str, Any]) -> list[dict[str, str]]:
    """Extract standard Mandarin examples from an English-Wiktionary record."""
    raw_examples: list[Any] = []
    for raw_sense in record.get("senses") or []:
        if isinstance(raw_sense, dict):
            raw_examples.extend(raw_sense.get("examples") or [])
    return _examples_from_raw(raw_examples)


def _zh_wiki_senses(
    record: dict[str, Any], headword: str
) -> list[dict[str, Any]]:
    """Return Chinese-gloss senses from zhwiktionary Kaikki records."""
    raw_examples_by_gloss: dict[str, list[Any]] = {}
    for raw_sense in record.get("senses") or []:
        if not isinstance(raw_sense, dict):
            continue
        glosses = raw_sense.get("glosses") or raw_sense.get("raw_glosses")
        gloss_items: list[Any]
        if isinstance(glosses, str):
            gloss_items = [glosses]
        elif isinstance(glosses, (list, tuple)):
            gloss_items = list(glosses)
        elif isinstance(glosses, dict):
            gloss_items = [glosses]
        else:
            gloss_items = []
        raw_gloss = "；".join(dedupe_strings(gloss_items))
        if raw_gloss:
            raw_examples_by_gloss.setdefault(raw_gloss, []).extend(
                raw_sense.get("examples") or []
            )
    out: list[dict[str, Any]] = []
    for sense in kaikki_senses(record):
        gloss = clean_text(sense.get("gloss"))
        if not gloss or not _CJK_RE.search(gloss):
            continue
        raw_examples = raw_examples_by_gloss.get(gloss)
        if raw_examples is None:
            for raw_gloss, candidates in raw_examples_by_gloss.items():
                if gloss in raw_gloss or raw_gloss in gloss:
                    raw_examples = candidates
                    break
        out.append({
            "gloss": gloss,
            "examples": _examples_from_raw(
                raw_examples or ()
            ),
        })
    return dedupe_senses(out)


def _kaikki_script_forms(
    record: dict[str, Any], headword: str
) -> tuple[list[str], list[str]]:
    """Return trusted Simplified and Traditional form spellings."""
    simplified: list[str] = []
    traditional: list[str] = []
    for raw in record.get("forms") or []:
        if not isinstance(raw, dict):
            continue
        form = clean_text(raw.get("form"))
        if not form or form == headword or not _CJK_RE.search(form):
            continue
        tags = [
            _norm_tag(tag)
            for tag in [*(raw.get("tags") or []), *(raw.get("raw_tags") or [])]
            if clean_text(tag)
        ]
        if any(_SKIP_SCRIPT_TAG_RE.search(tag) for tag in tags):
            continue
        if any(_SIMPLE_SCRIPT_TAG_RE.search(tag) for tag in tags):
            if form not in simplified:
                simplified.append(form)
        elif any(_TRAD_SCRIPT_TAG_RE.search(tag) for tag in tags):
            if form not in traditional:
                traditional.append(form)
    return simplified, traditional


def _register_script_relations(
    record: dict[str, Any],
    headword: str,
    trad_to_simp: dict[str, str],
) -> tuple[str, list[tuple[str, str]]]:
    """Resolve a simplified headword and return trad/simp relations."""
    simplified, traditional = _kaikki_script_forms(record, headword)
    relations: list[tuple[str, str]] = []
    for trad_form in traditional:
        trad_to_simp.setdefault(trad_form, headword)
        relations.append((trad_form, headword))
    if simplified:
        for simp_form in simplified:
            if not traditional:
                if not trad_to_simp.get(headword):
                    trad_to_simp[headword] = simp_form
                    relations.append((headword, simp_form))
    canonical = clean_text(trad_to_simp.get(headword, headword)) or headword
    if canonical != headword:
        relations.append((headword, canonical))
    deduped: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for trad, simp in relations:
        pair = (clean_text(trad), clean_text(simp))
        if (
            pair[0] and pair[1] and pair[0] != pair[1]
            and pair not in seen
        ):
            seen.add(pair)
            deduped.append(pair)
    return canonical, deduped


def _decode_sections(raw: Any) -> list[dict[str, Any]]:
    try:
        value = json.loads(str(raw or "[]"))
    except (TypeError, ValueError, json.JSONDecodeError):
        return []
    if not isinstance(value, list):
        return []
    return [section for section in value if isinstance(section, dict)]


def _find_section(
    sections: list[dict[str, Any]], label: str
) -> dict[str, Any] | None:
    for section in sections:
        if clean_text(section.get("label")) == label:
            return section
    return None


def _entry_has_example(sections: list[dict[str, Any]]) -> bool:
    for section in sections:
        for item in section.get("items") or []:
            if not isinstance(item, dict):
                continue
            for example in item.get("examples") or []:
                if isinstance(example, dict) and clean_text(example.get("text")):
                    return True
                if isinstance(example, str) and clean_text(example):
                    return True
    return False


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


def _combine_pos(left: str, right: str, headword: str) -> str:
    tokens: list[str] = []
    for raw in (left, right):
        cleaned = normalize_pos(raw, headword)
        for token in cleaned.split(" · "):
            if token and token not in tokens:
                tokens.append(token)
    if not tokens:
        return ""
    return normalize_pos(" · ".join(tokens[:2]), headword)


def _zh_phrase_like(
    headword: str, normalized: str, pos: str, *, min_length: int = 2
) -> bool:
    tokens = {
        token.strip().upper()
        for token in re.split(r"\s*[·•|/,;，]\s*", clean_text(pos))
        if token.strip()
    }
    if tokens & {"PHRASE", "IDIOM", "PROVERB", "EXPRESSION", "PREP_PHRASE"}:
        return True
    if len(normalized) < min_length:
        return False
    if not _CJK_RE.search(normalized):
        return False
    return not bool(re.search(r"\s", clean_text(headword)))


def _insert_form(
    conn: sqlite3.Connection, form: str, lemma: str
) -> None:
    form_norm = normalize_key(form, "zh")
    lemma_clean = clean_text(lemma)
    if not form_norm or not lemma_clean:
        return
    if normalize_key(lemma_clean, "zh") == form_norm:
        return
    exists = conn.execute(
        "SELECT 1 FROM forms WHERE form = ? AND lemma = ? LIMIT 1",
        (form_norm, lemma_clean),
    ).fetchone()
    if not exists:
        conn.execute(INSERT_FORM_SQL, (form_norm, lemma_clean))


def _insert_script_relations(
    conn: sqlite3.Connection,
    relations: Iterable[tuple[str, str]],
) -> None:
    for trad, simp in relations:
        trad_clean = clean_text(trad)
        simp_clean = clean_text(simp)
        if not trad_clean or not simp_clean or trad_clean == simp_clean:
            continue
        _insert_form(conn, trad_clean, simp_clean)
        _insert_form(conn, simp_clean, trad_clean)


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
            INSERT_PHRASE_SQL, phrase_parts(headword, normalized, "zh")
        )


def _reverse_trad_map(
    trad_to_simp: dict[str, str]
) -> dict[str, list[str]]:
    reversed_map: dict[str, list[str]] = {}
    for trad, simp in trad_to_simp.items():
        trad_clean = clean_text(trad)
        simp_clean = clean_text(simp)
        if not trad_clean or not simp_clean or trad_clean == simp_clean:
            continue
        reversed_map.setdefault(simp_clean, []).append(trad_clean)
    return reversed_map


def _reading_for(
    pinyin_map: dict[str, str],
    default: Any = "",
    *candidates: str,
) -> str:
    explicit = _clean_pinyin(default)
    if explicit:
        return explicit
    for candidate in candidates:
        key = clean_text(candidate)
        if not key:
            continue
        for lookup in (key, unicodedata.normalize("NFKC", key)):
            value = _clean_pinyin(pinyin_map.get(lookup, ""))
            if value:
                return value
    return ""


def _base_relations(
    headword: str,
    canonical: str,
    simp_to_trads: dict[str, list[str]],
) -> list[tuple[str, str]]:
    relations: list[tuple[str, str]] = []
    if canonical and canonical != headword:
        relations.append((headword, canonical))
    for trad in simp_to_trads.get(headword, ()):
        relations.append((trad, headword))
    for trad in simp_to_trads.get(canonical, ()):
        relations.append((trad, canonical))
    out: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for trad, simp in relations:
        pair = (clean_text(trad), clean_text(simp))
        if (
            pair[0] and pair[1] and pair[0] != pair[1]
            and pair not in seen
        ):
            seen.add(pair)
            out.append(pair)
    return out


def _merge_or_insert_entry(
    conn: sqlite3.Connection,
    *,
    headword: str,
    normalized: str,
    reading: str,
    pos: str,
    source_name: str,
    sections: list[dict[str, Any]],
    is_phrase: int,
    relations: Iterable[tuple[str, str]] = (),
    append_without_examples: bool = True,
) -> int | None:
    """Insert a new entry or merge sections into an existing normalized row."""
    ordered = order_sections(sections, "zh")
    if not normalized or not ordered:
        return None
    rows = _rows_for_norm(conn, normalized)
    if rows:
        row = _choose_row(rows, headword)
        assert row is not None
        existing = _decode_sections(row["sections_json"])
        changed = False
        for section in ordered:
            label = clean_text(section.get("label"))
            section_pos = clean_text(section.get("pos"))
            items = [
                item for item in (section.get("items") or [])
                if isinstance(item, dict)
            ]
            if merge_senses_into_sections(
                existing,
                label,
                section_pos,
                items,
                headword=clean_text(row["headword"]),
                append_without_examples=append_without_examples,
            ):
                changed = True
        new_reading = clean_text(row["reading"]) or clean_text(reading)
        new_pos = _combine_pos(
            clean_text(row["pos"]), clean_text(pos), clean_text(row["headword"])
        )
        new_is_phrase = max(int(row["is_phrase"] or 0), int(is_phrase))
        if changed:
            new_sections_json = sections_json(
                order_sections(existing, "zh"), "zh"
            )
        else:
            new_sections_json = row["sections_json"]
        if (
            changed
            or new_reading != clean_text(row["reading"])
            or new_pos != clean_text(row["pos"])
            or new_is_phrase != int(row["is_phrase"] or 0)
        ):
            conn.execute(
                "UPDATE entries SET reading = ?, pos = ?, sections_json = ?, "
                "is_phrase = ? WHERE id = ?",
                (
                    new_reading,
                    new_pos,
                    new_sections_json,
                    new_is_phrase,
                    int(row["id"]),
                ),
            )
        _insert_script_relations(conn, relations)
        if new_is_phrase:
            _ensure_phrase_row(conn, clean_text(row["headword"]), normalized)
        return int(row["id"])

    cursor = conn.execute(
        INSERT_ENTRY_SQL,
        (
            headword,
            normalized,
            clean_text(reading),
            "",
            normalize_pos(pos, headword),
            source_name,
            sections_json(ordered, "zh"),
            0,
            int(is_phrase),
        ),
    )
    _insert_script_relations(conn, relations)
    if is_phrase:
        _ensure_phrase_row(conn, headword, normalized)
    return int(cursor.lastrowid) if cursor.lastrowid else None


def _iter_data_rows(
    rows: Iterable[Any] | None, path: Path | None
) -> Iterator[Any]:
    if rows is not None:
        yield from rows
        return
    if path is not None:
        yield from iter_json_array(Path(path))


def _ingest_word_rows(
    conn: sqlite3.Connection,
    rows: Iterable[Any] | None,
    path: Path | None,
    pinyin_map: dict[str, str],
    simp_to_trads: dict[str, list[str]],
) -> None:
    """Stream chinese-xinhua word rows into the build database."""
    processed = 0
    for raw in _iter_data_rows(rows, path):
        if not isinstance(raw, dict):
            continue
        processed += 1
        headword = clean_text(raw.get("word") or raw.get("headword"))
        normalized = normalize_key(headword, "zh")
        if not headword or not normalized:
            continue
        explanation = clean_text(raw.get("explanation"))
        default_pinyin = raw.get("pinyin") or raw.get("reading") or ""
        modern, classical = parse_xinhua_word(
            headword, explanation, default_pinyin
        )
        sections: list[dict[str, Any] | None] = []
        if modern:
            sections.append(make_rich_section(
                "现代释义",
                "CHAR" if len(normalized) == 1 else "",
                modern,
                headword=headword,
            ))
        if classical:
            sections.append(make_rich_section(
                "古义考据",
                "",
                classical,
                headword=headword,
            ))
        clean_sections = [section for section in sections if section]
        if not clean_sections:
            continue
        reading = _reading_for(pinyin_map, default_pinyin, headword)
        pos = "CHAR" if len(normalized) == 1 else ""
        is_phrase = int(_zh_phrase_like(headword, normalized, pos))
        _merge_or_insert_entry(
            conn,
            headword=headword,
            normalized=normalized,
            reading=reading,
            pos=pos,
            source_name="chinese-xinhua word",
            sections=clean_sections,
            is_phrase=is_phrase,
            relations=_base_relations(
                headword, headword, simp_to_trads
            ),
            append_without_examples=True,
        )
        if processed % 10000 == 0:
            conn.commit()
    conn.commit()


def _ingest_ci_rows(
    conn: sqlite3.Connection,
    rows: Iterable[Any] | None,
    path: Path | None,
    pinyin_map: dict[str, str],
    simp_to_trads: dict[str, list[str]],
) -> None:
    """Stream chinese-xinhua ci rows into 现代释义 sections."""
    processed = 0
    for raw in _iter_data_rows(rows, path):
        if not isinstance(raw, dict):
            continue
        processed += 1
        headword = _clean_ci_headword(
            raw.get("ci") or raw.get("word") or raw.get("headword")
        )
        normalized = normalize_key(headword, "zh")
        if not headword or not normalized:
            continue
        senses = parse_xinhua_ci(
            headword, clean_text(raw.get("explanation"))
        )
        if not senses:
            continue
        section_pos = "CHAR" if len(normalized) == 1 else ""
        section = make_rich_section(
            "现代释义",
            section_pos,
            senses,
            headword=headword,
        )
        if section is None:
            continue
        reading = _reading_for(
            pinyin_map, "", headword, _base_headword(headword)
        )
        is_phrase = int(_zh_phrase_like(headword, normalized, section_pos))
        _merge_or_insert_entry(
            conn,
            headword=headword,
            normalized=normalized,
            reading=reading,
            pos=section_pos,
            source_name="chinese-xinhua ci",
            sections=[section],
            is_phrase=is_phrase,
            relations=_base_relations(
                headword, headword, simp_to_trads
            ),
            append_without_examples=True,
        )
        if processed % 10000 == 0:
            conn.commit()
    conn.commit()


def _ingest_idiom_rows(
    conn: sqlite3.Connection,
    rows: Iterable[Any] | None,
    path: Path | None,
    pinyin_map: dict[str, str],
    simp_to_trads: dict[str, list[str]],
) -> None:
    """Stream chinese-xinhua idiom rows into 成语释义 sections."""
    processed = 0
    for raw in _iter_data_rows(rows, path):
        if not isinstance(raw, dict):
            continue
        processed += 1
        headword = clean_text(
            raw.get("word") or raw.get("idiom") or raw.get("headword")
        )
        normalized = normalize_key(headword, "zh")
        if not headword or not normalized:
            continue
        senses = parse_xinhua_idiom(
            headword,
            clean_text(raw.get("explanation")),
            clean_text(raw.get("example")),
            clean_text(raw.get("derivation")),
        )
        if not senses:
            continue
        section = make_rich_section(
            "成语释义", "IDIOM", senses, headword=headword
        )
        if section is None:
            continue
        reading = _reading_for(
            pinyin_map, raw.get("pinyin") or "", headword
        )
        is_phrase = 1 if len(normalized) >= 3 else 0
        _merge_or_insert_entry(
            conn,
            headword=headword,
            normalized=normalized,
            reading=reading,
            pos="IDIOM",
            source_name="chinese-xinhua idiom",
            sections=[section],
            is_phrase=is_phrase,
            relations=_base_relations(
                headword, headword, simp_to_trads
            ),
            append_without_examples=True,
        )
        if processed % 10000 == 0:
            conn.commit()
    conn.commit()


def _merge_relations(
    *groups: Iterable[tuple[str, str]],
) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for group in groups:
        for trad, simp in group:
            pair = (clean_text(trad), clean_text(simp))
            if (
                pair[0] and pair[1] and pair[0] != pair[1]
                and pair not in seen
            ):
                seen.add(pair)
                out.append(pair)
    return out


def _ingest_zh_wiki_records(
    conn: sqlite3.Connection,
    records: Iterable[dict[str, Any]] | None,
    path: Path | None,
    pinyin_map: dict[str, str],
    trad_to_simp: dict[str, str],
    simp_to_trads: dict[str, list[str]],
) -> None:
    """Stream zhwiktionary records and merge/add Chinese entries."""
    if records is None:
        if path is None:
            return
        records = iter_kaikki_jsonl(Path(path))
    processed = 0
    for record in records:
        if not isinstance(record, dict) or not _is_chinese_record(record):
            continue
        processed += 1
        headword = clean_text(record.get("word") or record.get("headword"))
        if not headword:
            continue
        canonical, relations = _register_script_relations(
            record, headword, trad_to_simp
        )
        normalized = normalize_key(canonical, "zh")
        if not normalized:
            continue
        senses = _zh_wiki_senses(record, canonical)
        if not senses:
            continue
        pos = _extract_record_pos(record, canonical)
        if not pos and len(normalized) == 1:
            pos = "CHAR"
        section = make_rich_section(
            "现代释义", pos, senses, headword=canonical
        )
        if section is None:
            continue
        reading = (
            _extract_mandarin_pinyin(record)
            or _reading_for(pinyin_map, "", headword, canonical)
        )
        all_relations = _merge_relations(
            _base_relations(headword, canonical, simp_to_trads),
            relations,
        )
        _merge_or_insert_entry(
            conn,
            headword=canonical,
            normalized=normalized,
            reading=reading,
            pos=pos,
            source_name="Kaikki zhwiktionary 汉语",
            sections=[section],
            is_phrase=int(_zh_phrase_like(
                canonical, normalized, pos
            )),
            relations=all_relations,
            append_without_examples=True,
        )
        if processed % 10000 == 0:
            conn.commit()
    conn.commit()


def _enrich_en_wiki_records(
    conn: sqlite3.Connection,
    records: Iterable[dict[str, Any]] | None,
    path: Path | None,
    pinyin_map: dict[str, str],
    trad_to_simp: dict[str, str],
) -> None:
    """Enrich existing Chinese entries with English-Wiktionary data."""
    if records is None:
        if path is None:
            return
        records = iter_kaikki_jsonl(Path(path))
    processed = 0
    for record in records:
        if not isinstance(record, dict) or not _is_chinese_record(record):
            continue
        processed += 1
        headword = clean_text(record.get("word") or record.get("headword"))
        if not headword:
            continue
        canonical, relations = _register_script_relations(
            record, headword, trad_to_simp
        )
        normalized = normalize_key(canonical, "zh")
        rows = _rows_for_norm(conn, normalized) if normalized else []
        if not rows and headword != canonical:
            fallback_norm = normalize_key(headword, "zh")
            rows = _rows_for_norm(conn, fallback_norm) if fallback_norm else []
        row = _choose_row(rows, canonical) or _choose_row(rows, headword)
        if row is None:
            continue
        reading = (
            _extract_mandarin_pinyin(record)
            or _reading_for(pinyin_map, "", headword, canonical)
        )
        pos = _extract_record_pos(record, clean_text(row["headword"]))
        examples = _kaikki_examples(record)
        sections = _decode_sections(row["sections_json"])
        changed_sections = False
        if examples:
            modern = _find_section(sections, "现代释义")
            first: dict[str, Any] | None = None
            if modern is not None:
                items = modern.get("items")
                if isinstance(items, list) and items and isinstance(items[0], dict):
                    first = items[0]
            if first is None:
                for section in order_sections(sections, "zh"):
                    items = section.get("items")
                    if isinstance(items, list) and items and isinstance(items[0], dict):
                        first = items[0]
                        break
            if first is not None:
                existing_examples = first.get("examples") or []
                merged = clean_examples(
                    [*existing_examples, *examples], limit=MAX_EXAMPLES
                )
                if merged != existing_examples:
                    first["examples"] = merged
                    changed_sections = True
        old_reading = clean_text(row["reading"])
        old_pos = clean_text(row["pos"])
        new_reading = old_reading or clean_text(reading)
        new_pos = _combine_pos(
            old_pos, pos, clean_text(row["headword"])
        )
        new_is_phrase = max(
            int(row["is_phrase"] or 0),
            int(_zh_phrase_like(
                clean_text(row["headword"]),
                clean_text(row["normalized"]),
                new_pos,
            )),
        )
        if (
            changed_sections
            or new_reading != old_reading
            or new_pos != old_pos
            or new_is_phrase != int(row["is_phrase"] or 0)
        ):
            conn.execute(
                "UPDATE entries SET reading = ?, pos = ?, sections_json = ?, "
                "is_phrase = ? WHERE id = ?",
                (
                    new_reading,
                    new_pos,
                    sections_json(
                        order_sections(sections, "zh"), "zh"
                    ) if changed_sections else row["sections_json"],
                    new_is_phrase,
                    int(row["id"]),
                ),
            )
            if new_is_phrase:
                _ensure_phrase_row(
                    conn, clean_text(row["headword"]),
                    clean_text(row["normalized"]),
                )
        _insert_script_relations(conn, relations)
        if processed % 10000 == 0:
            conn.commit()
    conn.commit()


def _collect_tatoeba_targets(
    conn: sqlite3.Connection,
) -> dict[str, int]:
    """Collect zero-example entries with 2-6 char Chinese headwords."""
    targets: dict[str, int] = {}
    rows = conn.execute(
        "SELECT id, headword, sections_json FROM entries "
        "WHERE instr(sections_json, ?) = 0",
        ('"examples":[{',),
    )
    for row in rows:
        headword = clean_text(row["headword"])
        if not (2 <= len(headword) <= 6) or not _CJK_RE.search(headword):
            continue
        sections = _decode_sections(row["sections_json"])
        if _entry_has_example(sections):
            continue
        has_items = any(
            isinstance(section.get("items"), list) and section.get("items")
            for section in sections
        )
        if not has_items:
            continue
        targets.setdefault(headword, int(row["id"]))
    return targets


def _tatoeba_pair_score(pair: tuple[str, str]) -> tuple[int, int, int]:
    cmn, translation = pair
    ideal = 0 if 6 <= len(cmn) <= 45 else 1
    return (ideal, len(cmn) + len(translation), len(cmn))


def _scan_tatoeba_pairs(
    pairs: Iterable[tuple[str, str]] | None,
    targets: dict[str, int],
) -> dict[int, list[tuple[str, str]]]:
    candidates: dict[int, list[tuple[str, str]]] = {}
    if pairs is None or not targets:
        return candidates
    by_len: dict[int, set[str]] = {}
    prefix_lengths: dict[str, set[int]] = {}
    for headword in targets:
        length = len(headword)
        if not (2 <= length <= 6):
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
        cmn = clean_text(raw_pair[0])
        translation = clean_text(raw_pair[1])
        if (
            not cmn or not translation
            or len(cmn) > 120 or len(translation) > 160
            or "\n" in cmn or "\t" in cmn
            or "\n" in translation or "\t" in translation
            or "http" in cmn.casefold()
            or "http" in translation.casefold()
        ):
            continue
        found: set[str] = set()
        size = len(cmn)
        for index in range(size - 1):
            lengths = sorted_prefix.get(cmn[index:index + 2])
            if not lengths:
                continue
            remaining = size - index
            for length in lengths:
                if length > remaining:
                    break
                piece = cmn[index:index + length]
                if piece in by_len[length]:
                    found.add(piece)
        pair = (cmn, translation)
        for headword in found:
            target_id = targets[headword]
            current = candidates.setdefault(target_id, [])
            if pair in current:
                continue
            if len(current) < 2:
                current.append(pair)
                continue
            worst_index = max(
                range(len(current)),
                key=lambda i: _tatoeba_pair_score(current[i]),
            )
            if (
                _tatoeba_pair_score(pair)
                < _tatoeba_pair_score(current[worst_index])
            ):
                current[worst_index] = pair
    return candidates


def _apply_tatoeba_examples(
    conn: sqlite3.Connection,
    pairs: Iterable[tuple[str, str]] | None,
) -> None:
    targets = _collect_tatoeba_targets(conn)
    if not targets:
        return
    candidates = _scan_tatoeba_pairs(pairs, targets)
    if not candidates:
        return
    updated = 0
    for target_id, pairs_for_entry in candidates.items():
        row = conn.execute(
            "SELECT sections_json FROM entries WHERE id = ?",
            (int(target_id),),
        ).fetchone()
        if row is None:
            continue
        sections = _decode_sections(row["sections_json"])
        if _entry_has_example(sections):
            continue
        first_item: dict[str, Any] | None = None
        for section in order_sections(sections, "zh"):
            items = section.get("items")
            if isinstance(items, list) and items and isinstance(items[0], dict):
                first_item = items[0]
                break
        if first_item is None:
            continue
        examples = clean_examples(
            [
                {"text": cmn, "reading": "", "translation": translation}
                for cmn, translation in pairs_for_entry
            ],
            limit=2,
        )
        if not examples:
            continue
        first_item["examples"] = examples
        conn.execute(
            "UPDATE entries SET sections_json = ? WHERE id = ?",
            (
                sections_json(order_sections(sections, "zh"), "zh"),
                int(target_id),
            ),
        )
        updated += 1
        if updated % 10000 == 0:
            conn.commit()
    conn.commit()


def _count_example_entries(conn: sqlite3.Connection) -> int:
    count = 0
    rows = conn.execute(
        "SELECT sections_json FROM entries WHERE instr(sections_json, ?) > 0",
        ('"examples":[{',),
    )
    for row in rows:
        if _entry_has_example(_decode_sections(row["sections_json"])):
            count += 1
    return count


def build_zh_database(
    db_path: Path,
    *,
    word_rows: Iterable[dict[str, Any]] | None = None,
    ci_rows: Iterable[dict[str, Any]] | None = None,
    idiom_rows: Iterable[dict[str, Any]] | None = None,
    word_path: Path | None = None,
    ci_path: Path | None = None,
    idiom_path: Path | None = None,
    zh_wiki_records: Iterable[dict[str, Any]] | None = None,
    zh_wiki_path: Path | None = None,
    en_zh_wiki_records: Iterable[dict[str, Any]] | None = None,
    en_zh_wiki_path: Path | None = None,
    cedict_lines: Iterable[str] | None = None,
    cedict_path: Path | None = None,
    tatoeba_pairs: Iterable[tuple[str, str]] | None = None,
    tatoeba_cmn_path: Path | None = None,
    tatoeba_eng_path: Path | None = None,
    tatoeba_links_path: Path | None = None,
    warnings: list[str] | None = None,
) -> dict[str, int]:
    """Build dict_zh.db from chinese-xinhua, Kaikki, CEDICT and Tatoeba."""
    warn_list = warnings if warnings is not None else []
    conn = open_build_db(Path(db_path))
    try:
        # The normalization index must exist before any streaming enrichment.
        create_indexes(conn)
        try:
            pinyin_map, trad_to_simp = load_cedict(
                cedict_path, lines=cedict_lines
            )
        except (OSError, RuntimeError, EOFError, ValueError) as exc:
            pinyin_map, trad_to_simp = {}, {}
            if cedict_path is not None or cedict_lines is not None:
                warn_list.append(f"已跳过 CC-CEDICT（{exc}）")
        simp_to_trads = _reverse_trad_map(trad_to_simp)

        _ingest_word_rows(
            conn, word_rows, word_path, pinyin_map, simp_to_trads
        )
        _ingest_ci_rows(
            conn, ci_rows, ci_path, pinyin_map, simp_to_trads
        )
        _ingest_idiom_rows(
            conn, idiom_rows, idiom_path, pinyin_map, simp_to_trads
        )

        if zh_wiki_records is not None or zh_wiki_path is not None:
            try:
                _ingest_zh_wiki_records(
                    conn,
                    zh_wiki_records,
                    zh_wiki_path,
                    pinyin_map,
                    trad_to_simp,
                    simp_to_trads,
                )
            except (OSError, RuntimeError, EOFError) as exc:
                warn_list.append(
                    f"已跳过 Kaikki zhwiktionary 汉语（{exc}）"
                )

        if en_zh_wiki_records is not None or en_zh_wiki_path is not None:
            try:
                _enrich_en_wiki_records(
                    conn,
                    en_zh_wiki_records,
                    en_zh_wiki_path,
                    pinyin_map,
                    trad_to_simp,
                )
            except (OSError, RuntimeError, EOFError) as exc:
                warn_list.append(
                    f"已跳过 Kaikki Chinese（English Wiktionary）（{exc}）"
                )

        if tatoeba_pairs is not None:
            try:
                _apply_tatoeba_examples(conn, tatoeba_pairs)
            except (OSError, RuntimeError, EOFError) as exc:
                warn_list.append(f"已跳过 Tatoeba cmn-eng 例句（{exc}）")
        elif (
            tatoeba_cmn_path is not None
            or tatoeba_eng_path is not None
            or tatoeba_links_path is not None
        ):
            if (
                tatoeba_cmn_path is None
                or tatoeba_eng_path is None
                or tatoeba_links_path is None
                or not Path(tatoeba_cmn_path).is_file()
                or not Path(tatoeba_eng_path).is_file()
                or not Path(tatoeba_links_path).is_file()
            ):
                warn_list.append("已跳过 Tatoeba cmn-eng 例句（句子或链接文件缺失）")
            else:
                try:
                    pairs = load_tatoeba_bilingual(
                        Path(tatoeba_cmn_path),
                        Path(tatoeba_eng_path),
                        Path(tatoeba_links_path),
                    )
                    _apply_tatoeba_examples(conn, pairs)
                    del pairs
                except (
                    OSError, RuntimeError, EOFError, ValueError
                ) as exc:
                    warn_list.append(f"已跳过 Tatoeba cmn-eng 例句（{exc}）")

        entry_count = int(
            conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0]
        )
        phrase_count = int(
            conn.execute("SELECT COUNT(*) FROM phrases").fetchone()[0]
        )
        example_entries = _count_example_entries(conn)
        finalize_db(
            conn,
            "zh",
            entry_count,
            ZH_SOURCES_DESC,
            phrase_count=phrase_count,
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
