"""Context-aware Japanese reading disambiguation engine.

Resolution priority:
1. ``ruby``: Explicit EPUB ``<ruby><rt>`` reading normalized to hiragana.
2. ``sudachi``: Lazy, thread-safe ``SudachiPy`` (``sudachidict-core``) tokenization
   with Mode C -> Mode B fallback and inflection/lemma stem mapping.
3. ``heuristic``: Lightweight collocation and okurigana rules when SudachiPy is
   unavailable or sentence context is absent.
4. ``none``: Unable to disambiguate reliably; caller falls back to default reading.
"""
from __future__ import annotations

import logging
import re
import threading
import unicodedata
from typing import Any

logger = logging.getLogger(__name__)

_init_lock = threading.Lock()
_tokenizer_checked = False
_tokenizer: Any = None
_split_mode_c: Any = None
_split_mode_b: Any = None

_HIRAGANA_RE = re.compile(r"^[\u3041-\u3096\u309d-\u309f\u30fc]+$")
_TRAILING_HIRAGANA_RE = re.compile(r"([\u3041-\u3096]+)$")


def normalize_to_hiragana(text: str) -> str:
    """Normalize Japanese text/kana (including half-width katakana) to hiragana."""
    raw = unicodedata.normalize("NFKC", str(text or "")).strip()
    if not raw:
        return ""

    out: list[str] = []
    for ch in raw:
        code = ord(ch)
        # Full-width Katakana (ァ..ヶ) and iteration marks (ヽ, ヾ) -> Hiragana
        if (0x30A1 <= code <= 0x30F6) or code in (0x30FD, 0x30FE):
            out.append(chr(code - 0x60))
        else:
            out.append(ch)
    return "".join(out)


def _get_tokenizer() -> tuple[Any, Any, Any]:
    """Lazily initialize and cache the SudachiPy tokenizer in a thread-safe way."""
    global _tokenizer_checked, _tokenizer, _split_mode_c, _split_mode_b
    if _tokenizer_checked:
        return _tokenizer, _split_mode_c, _split_mode_b

    with _init_lock:
        if _tokenizer_checked:
            return _tokenizer, _split_mode_c, _split_mode_b
        try:
            from sudachipy import Dictionary, SplitMode

            _tokenizer = Dictionary(dict="core").create()
            _split_mode_c = SplitMode.C
            _split_mode_b = SplitMode.B
        except Exception as exc:
            logger.debug("SudachiPy unavailable, falling back to heuristics: %s", exc)
            _tokenizer = None
            _split_mode_c = None
            _split_mode_b = None
        finally:
            _tokenizer_checked = True
    return _tokenizer, _split_mode_c, _split_mode_b


def is_available() -> bool:
    """Return True if SudachiPy and SudachiDict-core are installed and usable."""
    tokenizer, _, _ = _get_tokenizer()
    return tokenizer is not None


def _normalize_candidates(candidate_readings: list[str] | None) -> list[str]:
    if not candidate_readings:
        return []
    seen: set[str] = set()
    normalized: list[str] = []
    for item in candidate_readings:
        norm = normalize_to_hiragana(item)
        if norm and norm not in seen:
            seen.add(norm)
            normalized.append(norm)
    return normalized


def _make_result(
    *,
    reading: str = "",
    source: str = "none",
    confidence: str = "low",
    matched_surface: str = "",
    pos: str = "",
    candidates: list[str] | None = None,
) -> dict[str, Any]:
    norm_reading = normalize_to_hiragana(reading) if reading else ""
    in_candidates = bool(norm_reading and candidates and norm_reading in candidates)
    return {
        "reading": norm_reading,
        "source": source,
        "confidence": confidence,
        "matched_surface": matched_surface,
        "pos": pos,
        "matched_in_candidates": in_candidates,
    }


def _common_prefix_len(a: str, b: str) -> int:
    limit = min(len(a), len(b))
    idx = 0
    while idx < limit and a[idx] == b[idx]:
        idx += 1
    return idx


def _map_inflected_to_headword(
    word: str,
    surface: str,
    surface_reading: str,
    candidates: list[str],
) -> str:
    """Map an inflected surface reading (e.g. 開い -> ひらい) back to its lemma reading."""
    if not surface_reading:
        return ""
    if surface == word:
        return surface_reading

    prefix_len = _common_prefix_len(word, surface)
    if prefix_len == 0:
        return surface_reading

    word_tail = normalize_to_hiragana(word[prefix_len:])
    surf_tail = normalize_to_hiragana(surface[prefix_len:])

    reconstructed = ""
    if not surf_tail:
        reconstructed = surface_reading + word_tail
    elif surface_reading.endswith(surf_tail):
        stem_reading = surface_reading[: len(surface_reading) - len(surf_tail)]
        reconstructed = stem_reading + word_tail

    if candidates:
        if reconstructed and reconstructed in candidates:
            return reconstructed
        if surface_reading in candidates:
            return surface_reading
        # Stem-prefix match against candidates ending with the same okurigana
        best_cand = ""
        best_stem_len = 0
        for cand in candidates:
            if word_tail and not cand.endswith(word_tail):
                continue
            cand_stem = cand[: len(cand) - len(word_tail)] if word_tail else cand
            if cand_stem and surface_reading.startswith(cand_stem) and len(cand_stem) > best_stem_len:
                best_cand = cand
                best_stem_len = len(cand_stem)
        if best_cand:
            return best_cand

    return reconstructed or surface_reading


def _find_target_span(word: str, sentence: str, sentence_offset: int) -> tuple[int, int]:
    if not sentence or not word:
        return -1, -1
    if 0 <= sentence_offset < len(sentence):
        if sentence.startswith(word, sentence_offset):
            return sentence_offset, sentence_offset + len(word)
        return sentence_offset, sentence_offset + 1
    idx = sentence.find(word)
    if idx >= 0:
        return idx, idx + len(word)
    return -1, -1


def _align_morphemes(
    morphemes: list[Any],
    word: str,
    target_start: int,
    target_end: int,
) -> list[Any]:
    """Select morpheme(s) covering the target span or matching the headword lemma."""
    if not morphemes:
        return []

    if target_start >= 0:
        overlapping = [
            m for m in morphemes if m.end() > target_start and m.begin() < target_end
        ]
        if overlapping:
            # Prefer a single inflected morpheme when target_end was a 1-char anchor
            if len(overlapping) == 1:
                return overlapping
            # If the exact span matches concatenated surfaces, return them
            joined = "".join(m.surface() for m in overlapping)
            if joined == word or any(m.dictionary_form() == word for m in overlapping):
                return overlapping
            return overlapping

    # Fallback: match by dictionary_form / normalized_form when word is inflected
    for m in morphemes:
        if m.dictionary_form() == word or m.normalized_form() == word:
            return [m]
    return []


def _run_sudachi_mode(
    tokenizer: Any,
    mode: Any,
    word: str,
    sentence: str,
    target_start: int,
    target_end: int,
    candidates: list[str],
) -> dict[str, Any] | None:
    morphemes = list(tokenizer.tokenize(sentence, mode))
    matched = _align_morphemes(morphemes, word, target_start, target_end)
    if not matched:
        return None

    matched_surface = "".join(m.surface() for m in matched)
    raw_reading = "".join(m.reading_form() for m in matched)
    surf_reading = normalize_to_hiragana(raw_reading)
    if not surf_reading:
        return None

    pos_parts = [p for p in matched[0].part_of_speech() if p and p != "*"]
    pos_label = "-".join(pos_parts[:3])
    is_inflectable = bool(pos_parts and pos_parts[0] in ("動詞", "形容詞", "助動詞"))

    final_reading = surf_reading
    if len(matched) == 1 and (
        matched[0].dictionary_form() == word
        or matched[0].normalized_form() == word
        or (is_inflectable and matched_surface != word and _common_prefix_len(word, matched_surface) > 0)
    ):
        final_reading = _map_inflected_to_headword(
            word, matched_surface, surf_reading, candidates
        )

    in_candidates = bool(candidates and final_reading in candidates)
    confidence = "high" if (in_candidates or not candidates) else "medium"
    return _make_result(
        reading=final_reading,
        source="sudachi",
        confidence=confidence,
        matched_surface=matched_surface,
        pos=pos_label,
        candidates=candidates,
    )


def _disambiguate_with_sudachi(
    word: str,
    sentence: str,
    sentence_offset: int,
    candidates: list[str],
) -> dict[str, Any] | None:
    tokenizer, mode_c, mode_b = _get_tokenizer()
    if tokenizer is None:
        return None

    text = sentence if sentence else word
    target_start, target_end = (
        _find_target_span(word, sentence, sentence_offset)
        if sentence
        else (0, len(word))
    )

    res_c = _run_sudachi_mode(
        tokenizer, mode_c, word, text, target_start, target_end, candidates
    )
    if res_c is None:
        return _run_sudachi_mode(
            tokenizer, mode_b, word, text, target_start, target_end, candidates
        )

    # If Mode C merged too broadly (reading not in candidates or surface != word), retry Mode B
    needs_mode_b = bool(
        (candidates and not res_c["matched_in_candidates"])
        or (res_c["matched_surface"] and len(res_c["matched_surface"]) > len(word))
    )
    if needs_mode_b:
        res_b = _run_sudachi_mode(
            tokenizer, mode_b, word, text, target_start, target_end, candidates
        )
        if res_b is not None:
            if res_b["matched_in_candidates"] and not res_c["matched_in_candidates"]:
                return res_b
            if (
                not res_c["matched_in_candidates"]
                and res_b["matched_surface"] == word
                and res_c["matched_surface"] != word
            ):
                return res_b

    if not sentence and res_c["confidence"] == "high" and not res_c["matched_in_candidates"]:
        res_c["confidence"] = "medium"
    return res_c


# High-frequency context collocation rules:
# word -> list of (regex_pattern_in_sentence, reading, pos_hint)
_COLLOCATION_RULES: dict[str, list[tuple[re.Pattern[str], str, str]]] = {
    "人気": [
        (re.compile(r"人気(?:が|の)(?:ない|なく|なかった|しない|しなく|感じ)"), "ひとけ", "名詞-普通名詞"),
        (re.compile(r"(?:大人気|不人気|人気(?:が|を|の|者|投票|番組|商品|作品|記事))"), "にんき", "名詞-普通名詞"),
    ],
    "日本": [
        (re.compile(r"(?:日本一|全日本|日本晴|日本橋)"), "にっぽん", "名詞-固有名詞"),
        (re.compile(r"日本(?:語|人|史|画|食|文化|海|列島|全国)"), "にほん", "名詞-固有名詞"),
    ],
    "上手": [
        (re.compile(r"上手(?:に出|を|投げ)"), "うわて", "名詞-普通名詞"),
        (re.compile(r"(?:お上手|上手(?:に|だ|な|です|すぎ|く))"), "じょうず", "形状詞"),
    ],
    "下手": [
        (re.compile(r"下手(?:に出|を|投げ)"), "したて", "名詞-普通名詞"),
        (re.compile(r"(?:お下手|下手(?:に|だ|な|です|く))"), "へた", "形状詞"),
    ],
    "今日": [
        (re.compile(r"今日(?:は|も|の|から|まで|こそ|中|じゅう)"), "きょう", "名詞-普通名詞"),
    ],
    "明日": [
        (re.compile(r"明日(?:は|も|の|から|まで)"), "あした", "名詞-普通名詞"),
    ],
    "昨日": [
        (re.compile(r"昨日(?:は|も|の|から|まで)"), "きのう", "名詞-普通名詞"),
    ],
    "一日": [
        (re.compile(r"(?:毎月|今月|来月|先月|[一二三四五六七八九十0-9]+月)一日"), "ついたち", "名詞-普通名詞"),
        (re.compile(r"一日(?:中|じゅう|に|の|が|で)"), "いちにち", "名詞-普通名詞"),
    ],
    "何": [
        (re.compile(r"何(?:人|時|分|秒|日|年|月|個|本|枚|回|歳|才|番|階|度|だ|です|の|て|と)"), "なん", "代名詞"),
        (re.compile(r"何(?:か|も|が|を|に|で)"), "なに", "代名詞"),
    ],
    "市場": [
        (re.compile(r"(?:魚市場|青果市場|市場(?:に|へ|で)(?:行|買|売))"), "いちば", "名詞-普通名詞"),
        (re.compile(r"(?:株式市場|労働市場|金融市場|市場(?:調査|規模|経済|価値|価格|占有))"), "しじょう", "名詞-普通名詞"),
    ],
    "大家": [
        (re.compile(r"大家(?:さん|に|の|が)"), "おおや", "名詞-普通名詞"),
    ],
    "辛い": [
        (re.compile(r"辛(?:かった|い思い|い経験|い時|い現実|い別れ)"), "つらい", "形容詞"),
        (re.compile(r"辛(?:い料理|い味|いカレー|いラーメン|口)"), "からい", "形容詞"),
    ],
    "開く": [
        (re.compile(r"(?:花|本|店|会|心|道|扉|傘|ページ)(?:が|を|も)?開(?:く|き|け|いた|いて)"), "ひらく", "動詞"),
        (re.compile(r"(?:目|穴|席|間)(?:が|を|も)?開(?:く|き|け|いた|いて)"), "あく", "動詞"),
    ],
    "行う": [
        (re.compile(r"行(?:わ|いま|った|って|える|おう|われ)"), "おこなう", "動詞"),
    ],
    "行く": [
        (re.compile(r"行(?:きま|こう|って|った|ける|きたい)"), "いく", "動詞"),
    ],
}


def _extract_context_window(sentence: str, word: str, sentence_offset: int) -> str:
    if not sentence:
        return ""
    if 0 <= sentence_offset < len(sentence):
        start = max(0, sentence_offset - 8)
        end = min(len(sentence), sentence_offset + len(word) + 8)
        return sentence[start:end]
    return sentence


def _disambiguate_with_heuristic(
    word: str,
    sentence: str,
    sentence_offset: int,
    candidates: list[str],
) -> dict[str, Any] | None:
    window = _extract_context_window(sentence, word, sentence_offset)

    # 1. Contextual collocation rules
    rules = _COLLOCATION_RULES.get(word)
    if rules and window:
        for pattern, reading, pos_label in rules:
            if pattern.search(window):
                if not candidates or reading in candidates:
                    return _make_result(
                        reading=reading,
                        source="heuristic",
                        confidence="medium",
                        matched_surface=word,
                        pos=pos_label,
                        candidates=candidates,
                    )

    # 2. Okurigana suffix narrowing when candidate_readings is provided
    if candidates:
        match = _TRAILING_HIRAGANA_RE.search(word)
        if match:
            okurigana = normalize_to_hiragana(match.group(1))
            matched_cands = [c for c in candidates if c.endswith(okurigana)]
            if len(matched_cands) == 1:
                return _make_result(
                    reading=matched_cands[0],
                    source="heuristic",
                    confidence="medium",
                    matched_surface=word,
                    pos="",
                    candidates=candidates,
                )

    return None


def disambiguate_japanese_reading(
    word: str,
    *,
    sentence: str = "",
    sentence_offset: int = -1,
    ruby_reading: str = "",
    candidate_readings: list[str] | None = None,
) -> dict[str, Any]:
    """Disambiguate the Japanese hiragana reading of ``word`` in context.

    Args:
        word: Headword or surface token being looked up.
        sentence: Surrounding sentence context, if available.
        sentence_offset: Zero-based character offset of the token in ``sentence``.
        ruby_reading: Explicit ``<ruby><rt>`` reading from EPUB markup.
        candidate_readings: Known dictionary readings for ``word``.

    Returns:
        A dict with keys ``reading``, ``source``, ``confidence``,
        ``matched_surface``, ``pos``, and ``matched_in_candidates``.
    """
    clean_word = unicodedata.normalize("NFKC", str(word or "")).strip()
    candidates = _normalize_candidates(candidate_readings)

    # Tier 1: Explicit EPUB <ruby><rt>
    norm_ruby = normalize_to_hiragana(ruby_reading)
    if norm_ruby:
        return _make_result(
            reading=norm_ruby,
            source="ruby",
            confidence="high",
            matched_surface=clean_word,
            pos="",
            candidates=candidates,
        )

    if not clean_word:
        return _make_result(candidates=candidates)

    clean_sentence = unicodedata.normalize("NFKC", str(sentence or ""))

    # Tier 2: SudachiPy morphological analysis (when sentence context is present)
    if clean_sentence.strip():
        sudachi_res = _disambiguate_with_sudachi(
            clean_word, clean_sentence, sentence_offset, candidates
        )
        if sudachi_res is not None and sudachi_res["reading"]:
            return sudachi_res

    # Tier 3: Lightweight collocation / okurigana heuristics
    heuristic_res = _disambiguate_with_heuristic(
        clean_word, clean_sentence, sentence_offset, candidates
    )
    if heuristic_res is not None and heuristic_res["reading"]:
        return heuristic_res

    # Tier 2b: If no sentence was given and heuristics didn't match, still try Sudachi on word alone
    if not clean_sentence.strip():
        sudachi_res = _disambiguate_with_sudachi(clean_word, "", -1, candidates)
        if sudachi_res is not None and sudachi_res["reading"]:
            return sudachi_res

    # Tier 4: Unable to disambiguate
    return _make_result(candidates=candidates)


__all__ = [
    "normalize_to_hiragana",
    "is_available",
    "disambiguate_japanese_reading",
]
