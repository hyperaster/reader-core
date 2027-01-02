"""Compliant local dictionary importer & SQLite lookup engine.

Supports pure-Python parsing, security sanitization, and lightweight SQLite
indexing for user-provided local dictionaries:
- Yomitan / Yomichan (.zip)
- StarDict (.ifo + .idx + .dict / .dict.dz, or packaged .zip / .tar.gz)
- MDict (.mdx v1.2 / v2.0 + optional .mdd media archive)

All imported dictionaries are stored under ``<data_dir>/dicts/imports/<dict_id>/``
strictly isolated from application source code.
"""
from __future__ import annotations

import gzip
import hashlib
import html
import io
import json
import logging
import mimetypes
import os
import re
import shutil
import sqlite3
import struct
import tarfile
import time
import unicodedata
import zipfile
import zlib
from contextlib import closing
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Iterable

logger = logging.getLogger(__name__)

_BATCH_SIZE = 5000
_MAX_REDIRECT_DEPTH = 3
_MAX_LOOKUP_RESULTS = 12
_MAX_ARCHIVE_FILES = 10_000
_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB
_MAX_EXPANSION_RATIO = 120
_EXPANSION_CHECK_THRESHOLD = 10 * 1024 * 1024  # 10 MiB

_ALLOWED_HTML_TAGS = frozenset({
    "div", "span", "p", "br", "b", "i", "em", "strong",
    "ul", "ol", "li", "ruby", "rt", "rp", "sup", "sub",
    "table", "tr", "td", "th", "a", "img",
})
_VOID_HTML_TAGS = frozenset({"br", "img"})
_BLOCK_HTML_TAGS = frozenset({"div", "p", "li", "tr", "ul", "ol", "table"})
_DROP_CONTENT_TAGS = frozenset({
    "script", "style", "iframe", "object",
    "svg", "math", "applet", "frameset", "noscript",
})
_DROP_VOID_TAGS = frozenset({"embed", "frame", "param", "base", "meta", "link"})
_SAFE_URL_SCHEMES = ("http://", "https://")
_SAFE_STYLE_PROP_RE = re.compile(
    r"^\s*([a-z-]+)\s*:\s*([^;]+)\s*$", re.IGNORECASE
)
_ALLOWED_STYLE_PROPS = frozenset({
    "color", "background-color", "font-weight", "font-style",
    "text-decoration", "font-size", "margin", "margin-left",
    "margin-right", "margin-top", "margin-bottom", "padding",
    "padding-left", "padding-right", "padding-top", "padding-bottom",
    "display", "text-align", "vertical-align", "border",
    "border-bottom", "list-style-type",
})
_DANGEROUS_CSS_RE = re.compile(
    r"(?:javascript\s*:|vbscript\s*:|expression\s*\(|url\s*\(|"
    r"@import|behavior\s*:|-moz-binding)",
    re.IGNORECASE,
)

_KANA_RE = re.compile(r"[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]")
_ASCII_ALPHA_RE = re.compile(r"[A-Za-z]")
_DICT_ID_RE = re.compile(r"^imported:[A-Za-z0-9][A-Za-z0-9._-]{0,120}$")
_LINK_REDIRECT_RE = re.compile(
    r"^\s*@{1,3}LINK\s*=\s*(.+?)\s*$", re.IGNORECASE | re.DOTALL
)

_EXTRA_MIME_TYPES = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".spx": "audio/ogg",
    ".aac": "audio/aac",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".svg": "image/svg+xml",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
}


# ---------------------------------------------------------------------------
# Path & normalization helpers
# ---------------------------------------------------------------------------


def imports_dir(data_dir: Path | str) -> Path:
    """Return the root directory for user-imported local dictionaries."""
    return Path(data_dir) / "dicts" / "imports"


def _dropin_dir(data_dir: Path | str) -> Path:
    return imports_dir(data_dir) / "dropin"


def _validate_dict_id(dict_id: str) -> str:
    value = str(dict_id or "").strip()
    if not _DICT_ID_RE.match(value):
        raise ValueError(f"非法词典 ID: {dict_id!r}")
    return value


def _dict_dir(data_dir: Path | str, dict_id: str) -> Path:
    validated = _validate_dict_id(dict_id)
    root = imports_dir(data_dir).resolve()
    target = (root / validated).resolve()
    if not target.is_relative_to(root) or target == root:
        raise ValueError(f"非法词典路径: {dict_id!r}")
    return target


def _slugify(value: str) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).strip().lower()
    text = re.sub(r"[^a-z0-9]+", "-", text).strip("-")
    return text[:48]


def _make_dict_id(name_hint: str, digest_hex: str) -> str:
    slug = _slugify(name_hint)
    short_hash = digest_hex[:10]
    if slug:
        return f"imported:{slug}-{short_hash}"
    return f"imported:{short_hash}"


def _strip_trailing_punct(value: str) -> str:
    text = str(value or "").strip()
    while text and (
        text[-1].isspace() or unicodedata.category(text[-1]).startswith("P")
    ):
        text = text[:-1].rstrip()
    return text


def _detect_lang(word: str) -> str:
    text = unicodedata.normalize("NFKC", str(word or ""))
    if _KANA_RE.search(text):
        return "ja"
    if _ASCII_ALPHA_RE.search(text):
        return "en"
    return "zh"


def _katakana_to_hiragana(text: str) -> str:
    out: list[str] = []
    for ch in text:
        cp = ord(ch)
        out.append(chr(cp - 0x60) if 0x30A1 <= cp <= 0x30F6 else ch)
    return "".join(out)


def _normalize_key(value: str, lang: str = "") -> str:
    text = unicodedata.normalize("NFKC", str(value or ""))
    text = _strip_trailing_punct(text)
    lang_key = str(lang or "").strip().lower()
    if not lang_key:
        lang_key = _detect_lang(text)
    if lang_key == "en":
        return " ".join(text.split()).casefold()
    if lang_key == "ja" or _KANA_RE.search(text):
        text = _katakana_to_hiragana(text)
    return " ".join(text.split()).casefold() if _ASCII_ALPHA_RE.search(text) else " ".join(text.split())


def _clean_text(value: Any) -> str:
    text = str(value or "").replace("\x00", "")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return text.strip()


# ---------------------------------------------------------------------------
# Security: HTML sanitization & ZipSlip / TarSlip / ZipBomb protection
# ---------------------------------------------------------------------------


def _sanitize_style_attr(raw_style: str) -> str:
    if not raw_style or _DANGEROUS_CSS_RE.search(raw_style):
        return ""
    kept: list[str] = []
    for decl in raw_style.split(";"):
        m = _SAFE_STYLE_PROP_RE.match(decl)
        if not m:
            continue
        prop = m.group(1).strip().lower()
        val = m.group(2).strip()
        if prop in _ALLOWED_STYLE_PROPS and not _DANGEROUS_CSS_RE.search(val):
            kept.append(f"{prop}: {val}")
    return "; ".join(kept)


def _sanitize_url(raw_url: str, *, allow_relative: bool = False) -> str:
    cleaned = "".join(
        ch for ch in str(raw_url or "")
        if ord(ch) >= 0x20 and ord(ch) != 0x7F
    ).strip()
    if not cleaned:
        return ""
    lowered = cleaned.lower()
    if lowered.startswith(("javascript:", "vbscript:", "data:text/html")):
        return ""
    if lowered.startswith(_SAFE_URL_SCHEMES) or lowered.startswith("#"):
        return cleaned
    if lowered.startswith("entry://"):
        return "#" + cleaned[8:].lstrip("/")
    if lowered.startswith("data:image/"):
        if re.match(
            r"^data:image/(?:png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=]+$",
            lowered,
        ):
            return cleaned
        return ""
    if allow_relative and ":" not in cleaned.split("/", 1)[0]:
        parts = cleaned.replace("\\", "/").split("/")
        if ".." not in parts:
            return cleaned
    return ""


class _SafeHtmlSanitizer(HTMLParser):
    """Strict whitelist HTML sanitizer producing safe HTML and plain text."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._html_parts: list[str] = []
        self._text_parts: list[str] = []
        self._drop_stack: list[str] = []
        self._open_tags: list[str] = []

    def _append_text(self, text: str) -> None:
        if not text:
            return
        self._text_parts.append(text)

    def handle_starttag(
        self, tag: str, attrs: list[tuple[str, str | None]]
    ) -> None:
        tag_l = tag.lower()
        if self._drop_stack:
            if tag_l in _DROP_CONTENT_TAGS:
                self._drop_stack.append(tag_l)
            return
        if tag_l in _DROP_VOID_TAGS:
            return
        if tag_l in _DROP_CONTENT_TAGS:
            self._drop_stack.append(tag_l)
            return
        if tag_l == "br":
            self._html_parts.append("<br>")
            self._text_parts.append("\n")
            return
        if tag_l not in _ALLOWED_HTML_TAGS:
            if tag_l in {"h1", "h2", "h3", "h4", "h5", "h6", "dt", "dd", "blockquote"}:
                self._text_parts.append("\n")
            return

        if tag_l in _BLOCK_HTML_TAGS:
            self._text_parts.append("\n")

        safe_attrs: list[str] = []
        for raw_k, raw_v in attrs:
            if not raw_k:
                continue
            k = raw_k.strip().lower()
            v = "" if raw_v is None else str(raw_v)
            if k.startswith("on") or k in {"srcdoc", "formaction", "xlink:href"}:
                continue
            if k in {"class", "title", "lang", "dir"}:
                val = " ".join(v.split())[:200]
                if val:
                    safe_attrs.append(f'{k}="{html.escape(val, quote=True)}"')
            elif k in {"colspan", "rowspan"} and tag_l in {"td", "th"}:
                if v.strip().isdigit():
                    safe_attrs.append(f'{k}="{int(v.strip())}"')
            elif k == "style":
                cleaned_style = _sanitize_style_attr(v)
                if cleaned_style:
                    safe_attrs.append(
                        f'style="{html.escape(cleaned_style, quote=True)}"'
                    )
            elif k == "href" and tag_l == "a":
                safe_href = _sanitize_url(v, allow_relative=True)
                if safe_href:
                    safe_attrs.append(
                        f'href="{html.escape(safe_href, quote=True)}"'
                    )
                    if safe_href.startswith(("http://", "https://")):
                        safe_attrs.append('rel="noopener noreferrer"')
            elif k == "src" and tag_l == "img":
                safe_src = _sanitize_url(v, allow_relative=True)
                if safe_src:
                    safe_attrs.append(
                        f'src="{html.escape(safe_src, quote=True)}"'
                    )
            elif k == "alt" and tag_l == "img":
                safe_attrs.append(f'alt="{html.escape(v[:200], quote=True)}"')
            elif k in {"width", "height"} and tag_l == "img":
                if re.fullmatch(r"\d{1,4}(?:px|%)?", v.strip()):
                    safe_attrs.append(f'{k}="{v.strip()}"')

        attr_str = (" " + " ".join(safe_attrs)) if safe_attrs else ""
        self._html_parts.append(f"<{tag_l}{attr_str}>")
        if tag_l not in _VOID_HTML_TAGS:
            self._open_tags.append(tag_l)

    def handle_startendtag(
        self, tag: str, attrs: list[tuple[str, str | None]]
    ) -> None:
        tag_l = tag.lower()
        if tag_l in _DROP_CONTENT_TAGS or tag_l in _DROP_VOID_TAGS:
            return
        self.handle_starttag(tag_l, attrs)
        if (
            not self._drop_stack
            and tag_l in _ALLOWED_HTML_TAGS
            and tag_l not in _VOID_HTML_TAGS
            and self._open_tags
            and self._open_tags[-1] == tag_l
        ):
            self._open_tags.pop()
            self._html_parts.append(f"</{tag_l}>")

    def handle_endtag(self, tag: str) -> None:
        tag_l = tag.lower()
        if self._drop_stack:
            if tag_l == self._drop_stack[-1]:
                self._drop_stack.pop()
            elif tag_l in self._drop_stack:
                while self._drop_stack:
                    popped = self._drop_stack.pop()
                    if popped == tag_l:
                        break
            return
        if tag_l in _VOID_HTML_TAGS or tag_l not in _ALLOWED_HTML_TAGS:
            if tag_l in {"h1", "h2", "h3", "h4", "h5", "h6", "dt", "dd", "blockquote"}:
                self._text_parts.append("\n")
            return
        if tag_l in self._open_tags:
            while self._open_tags:
                popped = self._open_tags.pop()
                self._html_parts.append(f"</{popped}>")
                if popped in _BLOCK_HTML_TAGS:
                    self._text_parts.append("\n")
                if popped == tag_l:
                    break

    def handle_data(self, data: str) -> None:
        if self._drop_stack:
            return
        cleaned = data.replace("\x00", "")
        if cleaned:
            self._html_parts.append(html.escape(cleaned, quote=False))
            self._append_text(cleaned)

    def handle_comment(self, data: str) -> None:
        return

    def get_result(self) -> tuple[str, str]:
        while self._open_tags:
            popped = self._open_tags.pop()
            self._html_parts.append(f"</{popped}>")
        safe_html = "".join(self._html_parts).strip()
        raw_text = "".join(self._text_parts)
        lines = [" ".join(line.split()) for line in raw_text.splitlines()]
        plain_text = "\n".join(line for line in lines if line).strip()
        return safe_html, plain_text


def sanitize_html(raw_html: str) -> tuple[str, str]:
    """Sanitize arbitrary HTML to safe whitelist tags and extract plain text."""
    source = _clean_text(raw_html)
    if not source:
        return "", ""
    parser = _SafeHtmlSanitizer()
    parser.feed(source)
    parser.close()
    return parser.get_result()


def _validate_archive_relpath(raw_name: str) -> Path:
    name = str(raw_name or "").replace("\\", "/")
    if not name or "\x00" in name:
        raise ValueError(f"压缩包包含非法文件名: {raw_name!r}")
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        raise ValueError(f"检测到路径遍历风险（绝对路径）: {raw_name!r}")
    parts = [p for p in name.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        raise ValueError(f"检测到路径遍历风险（父级目录逃逸）: {raw_name!r}")
    return Path(*parts)


def _check_expansion_ratio(
    compressed_size: int,
    uncompressed_size: int,
    total_uncompressed: int,
) -> None:
    if total_uncompressed > _MAX_UNCOMPRESSED_BYTES:
        raise ValueError("压缩包解压总大小超出安全上限")
    if uncompressed_size > _EXPANSION_CHECK_THRESHOLD:
        if compressed_size <= 0:
            raise ValueError("压缩包条目大小异常")
        if uncompressed_size / compressed_size > _MAX_EXPANSION_RATIO:
            raise ValueError("检测到异常压缩膨胀率（疑似 Zip Bomb）")


def _safe_extract_zip(
    zf: zipfile.ZipFile,
    dest_dir: Path,
) -> list[Path]:
    """Safely extract zip archive with ZipSlip, symlink, and ZipBomb checks."""
    dest_root = dest_dir.resolve()
    dest_root.mkdir(parents=True, exist_ok=True)
    infos = zf.infolist()
    if len(infos) > _MAX_ARCHIVE_FILES:
        raise ValueError("压缩包文件数量超出安全限制")

    extracted: list[Path] = []
    total_bytes = 0
    for info in infos:
        # Reject POSIX symlinks (S_IFLNK = 0o120000)
        unix_mode = (info.external_attr >> 16) & 0o170000
        if unix_mode == 0o120000:
            raise ValueError(f"禁止解压符号链接: {info.filename!r}")
        if info.is_dir():
            rel = _validate_archive_relpath(info.filename)
            target = (dest_root / rel).resolve()
            if not target.is_relative_to(dest_root):
                raise ValueError(f"检测到 ZipSlip 目录逃逸: {info.filename!r}")
            target.mkdir(parents=True, exist_ok=True)
            continue

        rel = _validate_archive_relpath(info.filename)
        target = (dest_root / rel).resolve()
        if not target.is_relative_to(dest_root):
            raise ValueError(f"检测到 ZipSlip 路径逃逸: {info.filename!r}")

        _check_expansion_ratio(
            info.compress_size, info.file_size, total_bytes + info.file_size
        )
        target.parent.mkdir(parents=True, exist_ok=True)
        entry_actual = 0
        with zf.open(info, "r") as src, target.open("wb") as dst:
            while True:
                chunk = src.read(65536)
                if not chunk:
                    break
                entry_actual += len(chunk)
                total_bytes += len(chunk)
                _check_expansion_ratio(
                    info.compress_size, entry_actual, total_bytes
                )
                dst.write(chunk)
        extracted.append(target)
    return extracted


def _safe_extract_tar(
    tf: tarfile.TarFile,
    dest_dir: Path,
) -> list[Path]:
    """Safely extract tar/tar.gz archive with TarSlip and symlink checks."""
    dest_root = dest_dir.resolve()
    dest_root.mkdir(parents=True, exist_ok=True)
    members = tf.getmembers()
    if len(members) > _MAX_ARCHIVE_FILES:
        raise ValueError("压缩包文件数量超出安全限制")

    extracted: list[Path] = []
    total_bytes = 0
    for member in members:
        if (
            member.issym()
            or member.islnk()
            or member.isdev()
            or member.ischr()
            or member.isblk()
            or member.isfifo()
        ):
            raise ValueError(f"禁止解压链接或设备文件: {member.name!r}")
        if member.isdir():
            if member.name in (".", "./", ""):
                continue
            rel = _validate_archive_relpath(member.name)
            target = (dest_root / rel).resolve()
            if not target.is_relative_to(dest_root):
                raise ValueError(f"检测到 TarSlip 目录逃逸: {member.name!r}")
            target.mkdir(parents=True, exist_ok=True)
            continue
        if not member.isreg():
            continue

        rel = _validate_archive_relpath(member.name)
        target = (dest_root / rel).resolve()
        if not target.is_relative_to(dest_root):
            raise ValueError(f"检测到 TarSlip 路径逃逸: {member.name!r}")

        total_bytes += max(0, int(member.size))
        if total_bytes > _MAX_UNCOMPRESSED_BYTES:
            raise ValueError("压缩包解压总大小超出安全上限")

        src = tf.extractfile(member)
        if src is None:
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with src, target.open("wb") as dst:
            while True:
                chunk = src.read(65536)
                if not chunk:
                    break
                dst.write(chunk)
        extracted.append(target)
    return extracted


def _validate_zip_entries_only(zf: zipfile.ZipFile) -> dict[str, zipfile.ZipInfo]:
    """Validate all zip member paths without extracting to disk."""
    infos = zf.infolist()
    if len(infos) > _MAX_ARCHIVE_FILES:
        raise ValueError("压缩包文件数量超出安全限制")
    by_name: dict[str, zipfile.ZipInfo] = {}
    total_bytes = 0
    for info in infos:
        unix_mode = (info.external_attr >> 16) & 0o170000
        if unix_mode == 0o120000:
            raise ValueError(f"禁止读取符号链接: {info.filename!r}")
        if info.is_dir():
            if info.filename not in (".", "./", "/"):
                _validate_archive_relpath(info.filename)
            continue
        rel = _validate_archive_relpath(info.filename)
        total_bytes += max(0, int(info.file_size))
        _check_expansion_ratio(info.compress_size, info.file_size, total_bytes)
        by_name[rel.as_posix()] = info
    return by_name


def _read_zip_member_bounded(
    zf: zipfile.ZipFile, info: zipfile.ZipInfo, max_bytes: int = 256 * 1024 * 1024
) -> bytes:
    out = bytearray()
    with zf.open(info, "r") as src:
        while True:
            chunk = src.read(65536)
            if not chunk:
                break
            out.extend(chunk)
            if len(out) > max_bytes:
                raise ValueError(f"成员文件过大: {info.filename!r}")
    return bytes(out)


# ---------------------------------------------------------------------------
# Pure Python RIPEMD-128 & LZO1X decompressor (for MDict v1.2 / v2.0)
# ---------------------------------------------------------------------------


_RMD_R1 = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
    3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12,
    1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2,
]
_RMD_R2 = [
    5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12,
    6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2,
    15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13,
    8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14,
]
_RMD_S1 = [
    11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8,
    7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12,
    11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5,
    11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12,
]
_RMD_S2 = [
    8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6,
    9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11,
    9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5,
    15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8,
]


def _rol32(x: int, n: int) -> int:
    x &= 0xFFFFFFFF
    return ((x << n) | (x >> (32 - n))) & 0xFFFFFFFF


def _ripemd128(data: bytes) -> bytes:
    """Pure Python RIPEMD-128 implementation (RFC / ISO 10118-3)."""
    msg = bytearray(data)
    bit_len = len(msg) * 8
    msg.append(0x80)
    while (len(msg) % 64) != 56:
        msg.append(0)
    msg.extend(struct.pack("<Q", bit_len))

    h0, h1, h2, h3 = 0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476

    for off in range(0, len(msg), 64):
        x = struct.unpack("<16I", msg[off : off + 64])
        al, bl, cl, dl = h0, h1, h2, h3
        ar, br, cr, dr = h0, h1, h2, h3

        for j in range(64):
            if j < 16:
                fl = bl ^ cl ^ dl
                fr = (br & dr) | (cr & (~dr & 0xFFFFFFFF))
                kl, kr = 0x00000000, 0x50A28BE6
            elif j < 32:
                fl = (bl & cl) | ((~bl & 0xFFFFFFFF) & dl)
                fr = (br | (~cr & 0xFFFFFFFF)) ^ dr
                kl, kr = 0x5A827999, 0x5C4DD124
            elif j < 48:
                fl = (bl | (~cl & 0xFFFFFFFF)) ^ dl
                fr = (br & cr) | ((~br & 0xFFFFFFFF) & dr)
                kl, kr = 0x6ED9EBA1, 0x6D703EF3
            else:
                fl = (bl & dl) | (cl & (~dl & 0xFFFFFFFF))
                fr = br ^ cr ^ dr
                kl, kr = 0x8F1BBCDC, 0x00000000

            tl = _rol32(al + fl + x[_RMD_R1[j]] + kl, _RMD_S1[j])
            al, dl, cl, bl = dl, cl, bl, tl

            tr = _rol32(ar + fr + x[_RMD_R2[j]] + kr, _RMD_S2[j])
            ar, dr, cr, br = dr, cr, br, tr

        t = (h1 + cl + dr) & 0xFFFFFFFF
        h1 = (h2 + dl + ar) & 0xFFFFFFFF
        h2 = (h3 + al + br) & 0xFFFFFFFF
        h3 = (h0 + bl + cr) & 0xFFFFFFFF
        h0 = t

    return struct.pack("<4I", h0, h1, h2, h3)


def _lzo1x_decompress(src: bytes, dst_len: int) -> bytes:
    """Pure Python LZO1X raw block decompressor."""
    if not src:
        return b""
    ip = 0
    end = len(src)
    out = bytearray()

    def copy_match(dist: int, length: int) -> None:
        if dist <= 0 or dist > len(out):
            raise ValueError("LZO1X 匹配偏移越界")
        if dist >= length:
            start = len(out) - dist
            out.extend(out[start : start + length])
        else:
            for _ in range(length):
                out.append(out[-dist])

    def read_ext(base: int) -> int:
        nonlocal ip
        val = base
        while ip < end and src[ip] == 0:
            val += 255
            ip += 1
        if ip >= end:
            raise ValueError("LZO1X 扩展长度截断")
        val += src[ip]
        ip += 1
        return val

    t = src[ip]
    ip += 1
    state = "main"

    if t > 17:
        lit = t - 17
        if ip + lit > end:
            raise ValueError("LZO1X 初始字面量截断")
        out.extend(src[ip : ip + lit])
        ip += lit
        if lit < 4:
            state = "match_next"
        else:
            state = "first_literal_run"

    while True:
        if state == "main":
            if ip >= end:
                break
            t = src[ip]
            ip += 1
            if t >= 16:
                state = "match"
                continue
            if t == 0:
                lit = 3 + read_ext(15)
            else:
                lit = 3 + t
            if ip + lit > end:
                raise ValueError("LZO1X 字面量截断")
            out.extend(src[ip : ip + lit])
            ip += lit
            state = "first_literal_run"

        if state == "first_literal_run":
            if ip >= end:
                break
            t = src[ip]
            ip += 1
            if t >= 16:
                state = "match"
                continue
            if ip >= end:
                raise ValueError("LZO1X M1 匹配截断")
            dist = 1 + 0x0800 + (t >> 2) + (src[ip] << 2)
            ip += 1
            copy_match(dist, 3)
            state = "match_done"

        if state == "match":
            if t >= 64:
                if ip >= end:
                    raise ValueError("LZO1X M2 匹配截断")
                dist = 1 + ((t >> 2) & 7) + (src[ip] << 3)
                ip += 1
                length = (t >> 5) - 1 + 2
                copy_match(dist, length)
                state = "match_done"
            elif t >= 32:
                length = t & 31
                if length == 0:
                    length = read_ext(31)
                if ip + 2 > end:
                    raise ValueError("LZO1X M3 匹配截断")
                v = src[ip] | (src[ip + 1] << 8)
                ip += 2
                dist = 1 + (v >> 2)
                t = v & 3
                copy_match(dist, length + 2)
                state = "match_done_have_t"
            elif t >= 16:
                dist = (t & 8) << 11
                length = t & 7
                if length == 0:
                    length = read_ext(7)
                if ip + 2 > end:
                    raise ValueError("LZO1X M4 匹配截断")
                v = src[ip] | (src[ip + 1] << 8)
                ip += 2
                dist += v >> 2
                t = v & 3
                if dist == 0:
                    # EOF marker when (t & 8) == 0 and v >> 2 == 0
                    break
                dist += 0x4000
                copy_match(dist, length + 2)
                state = "match_done_have_t"
            else:
                if ip >= end:
                    raise ValueError("LZO1X M1 短匹配截断")
                dist = 1 + (t >> 2) + (src[ip] << 2)
                ip += 1
                copy_match(dist, 2)
                state = "match_done"

        if state == "match_done":
            trail = t & 3
            if trail == 0:
                state = "main"
                continue
            lit = trail
            if ip + lit > end:
                raise ValueError("LZO1X 尾随字面量截断")
            out.extend(src[ip : ip + lit])
            ip += lit
            if ip >= end:
                break
            t = src[ip]
            ip += 1
            state = "match"
            continue

        if state == "match_done_have_t":
            if t == 0:
                state = "main"
                continue
            lit = t
            if ip + lit > end:
                raise ValueError("LZO1X 尾随字面量截断")
            out.extend(src[ip : ip + lit])
            ip += lit
            if ip >= end:
                break
            t = src[ip]
            ip += 1
            state = "match"
            continue

        if state == "match_next":
            lit = t & 3
            if lit:
                if ip + lit > end:
                    raise ValueError("LZO1X match_next 截断")
                out.extend(src[ip : ip + lit])
                ip += lit
            if ip >= end:
                break
            t = src[ip]
            ip += 1
            state = "match"

    if dst_len > 0 and len(out) > dst_len:
        return bytes(out[:dst_len])
    return bytes(out)


# ---------------------------------------------------------------------------
# SQLite schema & indexing helpers
# ---------------------------------------------------------------------------


def _init_index_db(db_path: Path) -> sqlite3.Connection:
    if db_path.exists():
        db_path.unlink()
    conn = sqlite3.connect(str(db_path), timeout=30)
    conn.execute("PRAGMA journal_mode=OFF")
    conn.execute("PRAGMA synchronous=OFF")
    conn.execute("PRAGMA temp_store=MEMORY")
    conn.execute(
        "CREATE TABLE meta ("
        "key TEXT PRIMARY KEY, "
        "value TEXT NOT NULL DEFAULT ''"
        ")"
    )
    conn.execute(
        "CREATE TABLE entries ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT, "
        "headword TEXT NOT NULL, "
        "normalized TEXT NOT NULL, "
        "reading TEXT NOT NULL DEFAULT '', "
        "readings_json TEXT NOT NULL DEFAULT '[]', "
        "pitch TEXT NOT NULL DEFAULT '', "
        "pos TEXT NOT NULL DEFAULT '', "
        "definition_html TEXT NOT NULL DEFAULT '', "
        "definition_text TEXT NOT NULL DEFAULT '', "
        "sections_json TEXT NOT NULL DEFAULT '[]'"
        ")"
    )
    conn.execute(
        "CREATE TABLE forms ("
        "form TEXT NOT NULL, "
        "lemma TEXT NOT NULL"
        ")"
    )
    conn.execute(
        "CREATE TABLE mdd_blocks ("
        "block_idx INTEGER PRIMARY KEY, "
        "mdd_relpath TEXT NOT NULL, "
        "file_offset INTEGER NOT NULL, "
        "comp_size INTEGER NOT NULL, "
        "decomp_size INTEGER NOT NULL, "
        "decomp_start INTEGER NOT NULL"
        ")"
    )
    conn.execute(
        "CREATE TABLE mdd_assets ("
        "key_norm TEXT PRIMARY KEY, "
        "key_orig TEXT NOT NULL, "
        "mdd_relpath TEXT NOT NULL, "
        "offset INTEGER NOT NULL, "
        "size INTEGER NOT NULL"
        ")"
    )
    return conn


def _finalize_index_db(conn: sqlite3.Connection, meta: dict[str, Any]) -> None:
    conn.executemany(
        "INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)",
        [(str(k), str(v)) for k, v in meta.items()],
    )
    conn.commit()
    conn.execute("CREATE INDEX idx_entries_headword ON entries(headword)")
    conn.execute("CREATE INDEX idx_entries_normalized ON entries(normalized)")
    conn.execute("CREATE INDEX idx_entries_reading ON entries(reading)")
    conn.execute("CREATE INDEX idx_forms_form ON forms(form)")
    conn.execute("CREATE INDEX idx_forms_lemma ON forms(lemma)")
    conn.commit()
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.commit()


def _make_sections(
    label: str,
    pos: str,
    plain_text: str,
) -> list[dict[str, Any]]:
    lines = [ln.strip() for ln in plain_text.splitlines() if ln.strip()]
    if not lines:
        return []
    items = [{"gloss": ln, "examples": []} for ln in lines[:24]]
    return [{"label": label, "pos": pos, "items": items}]


def _insert_batches(
    conn: sqlite3.Connection,
    entry_rows: list[tuple[Any, ...]],
    form_rows: list[tuple[str, str]],
) -> None:
    if entry_rows:
        conn.executemany(
            "INSERT INTO entries("
            "headword, normalized, reading, readings_json, pitch, pos, "
            "definition_html, definition_text, sections_json"
            ") VALUES(?,?,?,?,?,?,?,?,?)",
            entry_rows,
        )
        entry_rows.clear()
    if form_rows:
        conn.executemany(
            "INSERT INTO forms(form, lemma) VALUES(?,?)",
            form_rows,
        )
        form_rows.clear()
    conn.commit()


# ---------------------------------------------------------------------------
# Yomitan / Yomichan parser
# ---------------------------------------------------------------------------


def _yomitan_structured_to_html(node: Any) -> str:
    if node is None:
        return ""
    if isinstance(node, str):
        return html.escape(node, quote=False).replace("\n", "<br>")
    if isinstance(node, (int, float)):
        return html.escape(str(node), quote=False)
    if isinstance(node, list):
        return "".join(_yomitan_structured_to_html(child) for child in node)
    if not isinstance(node, dict):
        return ""

    if "type" in node and "tag" not in node:
        ntype = node.get("type")
        if ntype == "structured-content":
            return _yomitan_structured_to_html(node.get("content"))
        if ntype == "text":
            return _yomitan_structured_to_html(node.get("text", ""))
        if ntype == "image":
            path = str(node.get("path") or "")
            alt = str(node.get("title") or node.get("description") or "")
            safe_src = _sanitize_url(path, allow_relative=True)
            if safe_src:
                return (
                    f'<img src="{html.escape(safe_src, quote=True)}" '
                    f'alt="{html.escape(alt[:200], quote=True)}">'
                )
            return ""
        return _yomitan_structured_to_html(node.get("content"))

    tag = str(node.get("tag") or "span").lower()
    if tag == "br":
        return "<br>"
    if tag not in _ALLOWED_HTML_TAGS:
        return _yomitan_structured_to_html(node.get("content"))

    attrs: list[str] = []
    if tag == "a" and node.get("href"):
        safe_href = _sanitize_url(str(node["href"]), allow_relative=True)
        if safe_href:
            attrs.append(f'href="{html.escape(safe_href, quote=True)}"')
    if tag == "img" and node.get("path"):
        safe_src = _sanitize_url(str(node["path"]), allow_relative=True)
        if safe_src:
            attrs.append(f'src="{html.escape(safe_src, quote=True)}"')
        if node.get("title"):
            attrs.append(
                f'alt="{html.escape(str(node["title"])[:200], quote=True)}"'
            )
    if isinstance(node.get("style"), dict):
        css_pairs = []
        for k, v in node["style"].items():
            prop = re.sub(r"([A-Z])", lambda m: "-" + m.group(1).lower(), str(k))
            css_pairs.append(f"{prop}: {v}")
        cleaned_style = _sanitize_style_attr("; ".join(css_pairs))
        if cleaned_style:
            attrs.append(f'style="{html.escape(cleaned_style, quote=True)}"')
    if tag in {"td", "th"}:
        for span_key in ("colSpan", "rowSpan", "colspan", "rowspan"):
            val = node.get(span_key)
            if isinstance(val, int) and val > 0:
                attrs.append(f'{span_key.lower()}="{val}"')

    attr_str = (" " + " ".join(attrs)) if attrs else ""
    if tag in _VOID_HTML_TAGS:
        return f"<{tag}{attr_str}>"
    inner = _yomitan_structured_to_html(node.get("content"))
    return f"<{tag}{attr_str}>{inner}</{tag}>"


def _yomitan_extract_defs(
    raw_defs: Any,
) -> tuple[str, str, list[str]]:
    """Convert Yomitan definition list into (safe_html, plain_text, glosses)."""
    if not isinstance(raw_defs, list):
        raw_defs = [raw_defs] if raw_defs is not None else []
    html_parts: list[str] = []
    glosses: list[str] = []
    for item in raw_defs:
        if isinstance(item, str):
            raw_html = html.escape(item, quote=False).replace("\n", "<br>")
            safe_h, plain = sanitize_html(raw_html)
        elif isinstance(item, dict):
            raw_html = _yomitan_structured_to_html(item)
            safe_h, plain = sanitize_html(raw_html)
        elif isinstance(item, list):
            raw_html = _yomitan_structured_to_html(item)
            safe_h, plain = sanitize_html(raw_html)
        else:
            continue
        if safe_h:
            html_parts.append(f"<li>{safe_h}</li>")
        if plain:
            glosses.append(plain)
    if not html_parts and not glosses:
        return "", "", []
    if len(html_parts) == 1:
        combined_html = html_parts[0][4:-5]  # unwrap single <li>
    elif html_parts:
        combined_html = "<ol>" + "".join(html_parts) + "</ol>"
    else:
        combined_html = ""
    combined_text = "\n".join(glosses).strip()
    return combined_html, combined_text, glosses


def _format_pitch_value(raw_pitches: list[int]) -> str:
    unique = list(dict.fromkeys(raw_pitches))
    if not unique:
        return ""
    return ", ".join(f"[{p}]" for p in unique)


def _parse_yomitan_zip(
    zf: zipfile.ZipFile,
    members: dict[str, zipfile.ZipInfo],
    conn: sqlite3.Connection,
    *,
    source_lang_override: str = "",
    custom_name: str = "",
) -> dict[str, Any]:
    index_member = members.get("index.json")
    if index_member is None:
        # Check nested index.json if wrapped in a single folder
        for key, info in members.items():
            if key.endswith("/index.json") and key.count("/") == 1:
                index_member = info
                break
    if index_member is None:
        raise ValueError("Yomitan 词典压缩包缺少 index.json")

    index_data = json.loads(
        _read_zip_member_bounded(zf, index_member, 10 * 1024 * 1024).decode("utf-8")
    )
    if not isinstance(index_data, dict):
        raise ValueError("Yomitan index.json 格式无效")

    title = str(index_data.get("title") or "").strip()
    name = custom_name.strip() or title or "Yomitan Dictionary"
    revision = str(index_data.get("revision") or "").strip()
    author = str(index_data.get("author") or "").strip()
    description = str(index_data.get("description") or "").strip()
    src_lang = (
        source_lang_override.strip().lower()
        or str(index_data.get("sourceLanguage") or "").strip().lower()
        or "ja"
    )
    tgt_lang = str(index_data.get("targetLanguage") or "").strip().lower()
    fmt_ver = int(index_data.get("format") or index_data.get("version") or 3)

    # 1. Load term_meta_bank_*.json (pitch & freq)
    meta_banks = sorted(
        (k, v) for k, v in members.items()
        if re.search(r"(?:^|/)term_meta_bank_\d+\.json$", k)
    )
    pitch_by_pair: dict[tuple[str, str], list[int]] = {}
    pitch_by_expr: dict[str, list[int]] = {}
    freq_by_pair: dict[tuple[str, str], str] = {}
    freq_by_expr: dict[str, str] = {}

    for _, info in meta_banks:
        raw_json = _read_zip_member_bounded(zf, info, 128 * 1024 * 1024).decode("utf-8")
        items = json.loads(raw_json)
        if not isinstance(items, list):
            continue
        for row in items:
            if not isinstance(row, list) or len(row) < 3:
                continue
            expr = _clean_text(row[0])
            mode = str(row[1] or "").strip().lower()
            payload = row[2]
            if not expr:
                continue
            if mode == "pitch" and isinstance(payload, dict):
                m_reading = _clean_text(payload.get("reading") or "")
                pitches_list = payload.get("pitches")
                positions: list[int] = []
                if isinstance(pitches_list, list):
                    for p in pitches_list:
                        if isinstance(p, dict) and isinstance(p.get("position"), int):
                            positions.append(int(p["position"]))
                elif isinstance(payload.get("position"), int):
                    positions.append(int(payload["position"]))
                if positions:
                    if m_reading:
                        pitch_by_pair.setdefault((expr, m_reading), []).extend(positions)
                    pitch_by_expr.setdefault(expr, []).extend(positions)
            elif mode == "freq":
                f_reading = ""
                f_val = ""
                if isinstance(payload, (int, float, str)):
                    f_val = str(payload)
                elif isinstance(payload, dict):
                    f_reading = _clean_text(payload.get("reading") or "")
                    freq_obj = payload.get("frequency")
                    if isinstance(freq_obj, dict):
                        f_val = str(
                            freq_obj.get("displayValue")
                            or freq_obj.get("value")
                            or ""
                        )
                    elif freq_obj is not None:
                        f_val = str(freq_obj)
                    else:
                        f_val = str(
                            payload.get("displayValue")
                            or payload.get("value")
                            or ""
                        )
                if f_val:
                    if f_reading:
                        freq_by_pair.setdefault((expr, f_reading), f_val)
                    freq_by_expr.setdefault(expr, f_val)

    # 2. Parse term_bank_*.json
    term_banks = sorted(
        (k, v) for k, v in members.items()
        if re.search(r"(?:^|/)term_bank_\d+\.json$", k)
    )
    if not term_banks:
        raise ValueError("Yomitan 词典压缩包中未找到 term_bank_*.json")

    entry_rows: list[tuple[Any, ...]] = []
    form_rows: list[tuple[str, str]] = []
    seen_forms: set[tuple[str, str]] = set()
    entry_count = 0

    for _, info in term_banks:
        raw_json = _read_zip_member_bounded(zf, info, 128 * 1024 * 1024).decode("utf-8")
        items = json.loads(raw_json)
        if not isinstance(items, list):
            continue
        for row in items:
            if not isinstance(row, list) or len(row) < 6:
                continue
            headword = _clean_text(row[0])
            if not headword:
                continue
            reading = _clean_text(row[1])
            def_tags = _clean_text(row[2])
            if fmt_ver == 1 and not isinstance(row[5], list):
                raw_defs = row[5:]
            else:
                raw_defs = row[5]
            term_tags = _clean_text(row[7]) if len(row) > 7 else ""
            pos = " · ".join(
                t for t in dict.fromkeys((*def_tags.split(), *term_tags.split())) if t
            )

            def_html, def_text, glosses = _yomitan_extract_defs(raw_defs)
            if not def_text and not def_html:
                continue

            pitch_vals = pitch_by_pair.get((headword, reading)) or pitch_by_expr.get(headword) or []
            pitch_str = _format_pitch_value(pitch_vals)
            freq_val = freq_by_pair.get((headword, reading)) or freq_by_expr.get(headword) or ""

            section_items = [{"gloss": g, "examples": []} for g in glosses[:24]]
            if freq_val and section_items:
                section_items[0]["domain"] = f"freq:{freq_val}"
            sections = [{"label": name, "pos": pos, "items": section_items}]

            norm_headword = _normalize_key(headword, src_lang)
            readings_list = [reading] if reading else []

            entry_rows.append((
                headword,
                norm_headword,
                reading,
                json.dumps(readings_list, ensure_ascii=False),
                pitch_str,
                pos,
                def_html,
                def_text,
                json.dumps(sections, ensure_ascii=False),
            ))
            entry_count += 1

            # Index normalized reading & katakana/hiragana variants in forms
            if reading:
                norm_r = _normalize_key(reading, "ja" if src_lang == "ja" or _KANA_RE.search(reading) else src_lang)
                for r_key in dict.fromkeys((reading, norm_r)):
                    if r_key and r_key != headword and (r_key, headword) not in seen_forms:
                        seen_forms.add((r_key, headword))
                        form_rows.append((r_key, headword))
            if norm_headword and norm_headword != headword and (norm_headword, headword) not in seen_forms:
                seen_forms.add((norm_headword, headword))
                form_rows.append((norm_headword, headword))

            if len(entry_rows) >= _BATCH_SIZE:
                _insert_batches(conn, entry_rows, form_rows)

    _insert_batches(conn, entry_rows, form_rows)

    return {
        "format": "yomitan",
        "name": name,
        "source_name": name,
        "title": title or name,
        "author": author,
        "description": description,
        "revision": revision,
        "source_lang": src_lang,
        "target_langs": json.dumps([tgt_lang] if tgt_lang else [], ensure_ascii=False),
        "entry_count": str(entry_count),
    }


# ---------------------------------------------------------------------------
# StarDict parser (.ifo + .idx[.gz] + .dict[.dz] + optional .syn)
# ---------------------------------------------------------------------------


class _DictZipReader:
    """Random-access & sequential reader for DictZip (.dict.dz) or .dict/.gz."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.is_dz = False
        self.is_plain_gz = False
        self.chlen = 0
        self.chunk_offsets: list[int] = []
        self.chunk_lens: list[int] = []
        self._fp = path.open("rb")
        self._cached_chunk_idx = -1
        self._cached_chunk_data = b""
        self._plain_gz_cache: bytes | None = None
        self._parse_header()

    def close(self) -> None:
        self._fp.close()

    def __enter__(self) -> "_DictZipReader":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()

    def _parse_header(self) -> None:
        magic = self._fp.read(2)
        self._fp.seek(0)
        if magic != b"\x1f\x8b":
            return
        header = self._fp.read(10)
        if len(header) < 10:
            self.is_plain_gz = True
            return
        _, _, method, flags, _, _, _ = struct.unpack("<BBBBLBB", header)
        if method != 8:
            self.is_plain_gz = True
            return

        ra_parsed = False
        if flags & 0x04:  # FEXTRA
            xlen_raw = self._fp.read(2)
            if len(xlen_raw) < 2:
                self.is_plain_gz = True
                return
            xlen = struct.unpack("<H", xlen_raw)[0]
            extra = self._fp.read(xlen)
            pos = 0
            while pos + 4 <= len(extra):
                si1, si2, slen = struct.unpack("<BBH", extra[pos : pos + 4])
                sub = extra[pos + 4 : pos + 4 + slen]
                if si1 == ord("R") and si2 == ord("A") and len(sub) >= 6:
                    ver, chlen, chcnt = struct.unpack("<HHH", sub[:6])
                    if ver == 1 and chlen > 0 and len(sub) >= 6 + chcnt * 2:
                        self.chlen = chlen
                        self.chunk_lens = list(
                            struct.unpack(f"<{chcnt}H", sub[6 : 6 + chcnt * 2])
                        )
                        ra_parsed = True
                pos += 4 + slen

        if flags & 0x08:  # FNAME
            while True:
                b = self._fp.read(1)
                if not b or b == b"\x00":
                    break
        if flags & 0x10:  # FCOMMENT
            while True:
                b = self._fp.read(1)
                if not b or b == b"\x00":
                    break
        if flags & 0x02:  # FHCRC
            self._fp.read(2)

        if ra_parsed:
            data_start = self._fp.tell()
            off = data_start
            offsets: list[int] = []
            for clen in self.chunk_lens:
                offsets.append(off)
                off += clen
            self.chunk_offsets = offsets
            self.is_dz = True
        else:
            self.is_plain_gz = True

    def _read_dz_chunk(self, idx: int) -> bytes:
        if idx == self._cached_chunk_idx:
            return self._cached_chunk_data
        if idx < 0 or idx >= len(self.chunk_offsets):
            return b""
        self._fp.seek(self.chunk_offsets[idx])
        comp = self._fp.read(self.chunk_lens[idx])
        decomp = zlib.decompressobj(-zlib.MAX_WBITS).decompress(comp)
        self._cached_chunk_idx = idx
        self._cached_chunk_data = decomp
        return decomp

    def read_at(self, offset: int, size: int) -> bytes:
        if size <= 0:
            return b""
        if not self.is_dz and not self.is_plain_gz:
            self._fp.seek(offset)
            return self._fp.read(size)
        if self.is_plain_gz:
            if self._plain_gz_cache is None:
                with gzip.open(self.path, "rb") as gz:
                    self._plain_gz_cache = gz.read(_MAX_UNCOMPRESSED_BYTES)
            return self._plain_gz_cache[offset : offset + size]

        first_chunk = offset // self.chlen
        last_chunk = (offset + size - 1) // self.chlen
        buf = bytearray()
        for cidx in range(first_chunk, last_chunk + 1):
            chunk_data = self._read_dz_chunk(cidx)
            if not chunk_data:
                break
            c_start = 0 if cidx > first_chunk else (offset % self.chlen)
            buf.extend(chunk_data[c_start:])
            if len(buf) >= size:
                break
        return bytes(buf[:size])


def _parse_ifo(ifo_path: Path) -> dict[str, str]:
    raw = ifo_path.read_bytes()
    text = raw.decode("utf-8", errors="replace")
    lines = [ln.strip() for ln in text.replace("\r\n", "\n").split("\n") if ln.strip()]
    if not lines or "stardict" not in lines[0].lower():
        raise ValueError("无效的 StarDict .ifo 文件头")
    meta: dict[str, str] = {}
    for ln in lines[1:]:
        if "=" in ln:
            k, v = ln.split("=", 1)
            meta[k.strip().lower()] = v.strip()
    return meta


def _parse_idx(idx_path: Path, offset_bits: int) -> list[tuple[str, int, int]]:
    if idx_path.suffix.lower() == ".gz":
        with gzip.open(idx_path, "rb") as gz:
            data = gz.read(_MAX_UNCOMPRESSED_BYTES)
    else:
        data = idx_path.read_bytes()

    fmt = ">QI" if offset_bits == 64 else ">II"
    rec_tail = 12 if offset_bits == 64 else 8
    entries: list[tuple[str, int, int]] = []
    pos = 0
    total = len(data)
    while pos < total:
        nul = data.find(b"\x00", pos)
        if nul < 0 or nul + 1 + rec_tail > total:
            break
        word = data[pos:nul].decode("utf-8", errors="replace")
        offset, size = struct.unpack(fmt, data[nul + 1 : nul + 1 + rec_tail])
        entries.append((word, offset, size))
        pos = nul + 1 + rec_tail
    return entries


def _xdxf_to_html(raw: str) -> str:
    text = re.sub(r"</?(?:xdxf|ar|def|dtrn|co)\b[^>]*>", "", raw, flags=re.I)
    text = re.sub(r"<k\b[^>]*>(.*?)</k>", r"<b>\1</b><br>", text, flags=re.I | re.S)
    text = re.sub(r"<tr\b[^>]*>(.*?)</tr>", r"<span>[\1]</span> ", text, flags=re.I | re.S)
    text = re.sub(r"<ex\b[^>]*>(.*?)</ex>", r"<p><i>\1</i></p>", text, flags=re.I | re.S)
    text = re.sub(r"<c\b[^>]*>(.*?)</c>", r"<span>\1</span>", text, flags=re.I | re.S)
    return text


def _decode_stardict_payload(
    raw_bytes: bytes, sametypesequence: str
) -> tuple[str, str]:
    """Decode StarDict record payload into (safe_html, plain_text)."""
    chunks: list[tuple[str, bytes]] = []
    pos = 0
    total = len(raw_bytes)

    if sametypesequence:
        seq_len = len(sametypesequence)
        for idx, tchar in enumerate(sametypesequence):
            if pos >= total:
                break
            is_last = idx == seq_len - 1
            if tchar.isupper():
                if pos + 4 > total:
                    break
                sz = struct.unpack(">I", raw_bytes[pos : pos + 4])[0]
                pos += 4
                chunks.append((tchar, raw_bytes[pos : pos + sz]))
                pos += sz
            else:
                if is_last:
                    chunks.append((tchar, raw_bytes[pos:]))
                    pos = total
                else:
                    nul = raw_bytes.find(b"\x00", pos)
                    if nul < 0:
                        chunks.append((tchar, raw_bytes[pos:]))
                        pos = total
                    else:
                        chunks.append((tchar, raw_bytes[pos:nul]))
                        pos = nul + 1
    else:
        while pos < total:
            tchar = chr(raw_bytes[pos])
            pos += 1
            if tchar.isupper():
                if pos + 4 > total:
                    break
                sz = struct.unpack(">I", raw_bytes[pos : pos + 4])[0]
                pos += 4
                chunks.append((tchar, raw_bytes[pos : pos + sz]))
                pos += sz
            else:
                nul = raw_bytes.find(b"\x00", pos)
                if nul < 0:
                    chunks.append((tchar, raw_bytes[pos:]))
                    pos = total
                else:
                    chunks.append((tchar, raw_bytes[pos:nul]))
                    pos = nul + 1

    html_parts: list[str] = []
    for tchar, payload in chunks:
        if tchar.isupper():
            continue  # Skip binary resource blobs
        text = payload.decode("utf-8", errors="replace").replace("\x00", "").strip()
        if not text:
            continue
        if tchar in ("h", "g"):
            html_parts.append(text)
        elif tchar == "x":
            html_parts.append(_xdxf_to_html(text))
        elif tchar in ("t", "y"):
            html_parts.append(f'<span class="phonetic">/{html.escape(text)}/</span>')
        else:
            escaped = html.escape(text, quote=False).replace("\n", "<br>")
            html_parts.append(f"<div>{escaped}</div>")

    return sanitize_html("".join(html_parts))


def _find_stardict_siblings(ifo_path: Path) -> tuple[Path, Path, Path | None]:
    parent = ifo_path.parent
    stem = ifo_path.stem
    idx_path: Path | None = None
    for cand in (parent / f"{stem}.idx", parent / f"{stem}.idx.gz"):
        if cand.is_file():
            idx_path = cand
            break
    if idx_path is None:
        for p in parent.iterdir():
            if p.is_file() and p.name.lower().endswith((".idx", ".idx.gz")):
                idx_path = p
                break
    if idx_path is None:
        raise ValueError("未找到配套的 StarDict .idx 索引文件")

    dict_path: Path | None = None
    for cand in (parent / f"{stem}.dict.dz", parent / f"{stem}.dict"):
        if cand.is_file():
            dict_path = cand
            break
    if dict_path is None:
        for p in parent.iterdir():
            if p.is_file() and p.name.lower().endswith((".dict.dz", ".dict")):
                dict_path = p
                break
    if dict_path is None:
        raise ValueError("未找到配套的 StarDict .dict / .dict.dz 数据文件")

    syn_path: Path | None = None
    cand_syn = parent / f"{stem}.syn"
    if cand_syn.is_file():
        syn_path = cand_syn
    return idx_path, dict_path, syn_path


def _parse_stardict(
    ifo_path: Path,
    conn: sqlite3.Connection,
    *,
    source_lang_override: str = "",
    custom_name: str = "",
) -> dict[str, Any]:
    ifo = _parse_ifo(ifo_path)
    idx_path, dict_path, syn_path = _find_stardict_siblings(ifo_path)
    offset_bits = int(ifo.get("idxoffsetbits") or "32")
    if offset_bits not in (32, 64):
        offset_bits = 32
    sametypesequence = ifo.get("sametypesequence") or ""

    bookname = ifo.get("bookname") or ifo_path.stem
    name = custom_name.strip() or bookname
    author = ifo.get("author") or ""
    description = ifo.get("description") or ""
    revision = ifo.get("date") or ifo.get("version") or ""
    src_lang = source_lang_override.strip().lower()

    idx_entries = _parse_idx(idx_path, offset_bits)

    # Sort by offset so DictZip / gzip reads sequentially with O(1) memory!
    ordered_indices = sorted(
        range(len(idx_entries)), key=lambda i: idx_entries[i][1]
    )

    entry_rows: list[tuple[Any, ...]] = []
    form_rows: list[tuple[str, str]] = []
    seen_forms: set[tuple[str, str]] = set()
    entry_count = 0

    with _DictZipReader(dict_path) as dz:
        for i in ordered_indices:
            word, offset, size = idx_entries[i]
            headword = _clean_text(word)
            if not headword:
                continue
            payload = dz.read_at(offset, size)
            def_html, def_text = _decode_stardict_payload(payload, sametypesequence)
            if not def_text and not def_html:
                continue

            detected = src_lang or _detect_lang(headword)
            norm = _normalize_key(headword, detected)
            sections = _make_sections(name, "", def_text)

            entry_rows.append((
                headword,
                norm,
                "",
                "[]",
                "",
                "",
                def_html,
                def_text,
                json.dumps(sections, ensure_ascii=False),
            ))
            entry_count += 1

            if norm and norm != headword and (norm, headword) not in seen_forms:
                seen_forms.add((norm, headword))
                form_rows.append((norm, headword))

            if len(entry_rows) >= _BATCH_SIZE:
                _insert_batches(conn, entry_rows, form_rows)

    # Parse optional .syn synonyms
    if syn_path is not None and syn_path.is_file():
        syn_data = syn_path.read_bytes()
        pos = 0
        total = len(syn_data)
        while pos < total:
            nul = syn_data.find(b"\x00", pos)
            if nul < 0 or nul + 5 > total:
                break
            syn_word = _clean_text(
                syn_data[pos:nul].decode("utf-8", errors="replace")
            )
            orig_idx = struct.unpack(">I", syn_data[nul + 1 : nul + 5])[0]
            pos = nul + 5
            if syn_word and 0 <= orig_idx < len(idx_entries):
                lemma = _clean_text(idx_entries[orig_idx][0])
                if lemma:
                    detected = src_lang or _detect_lang(syn_word)
                    for fkey in dict.fromkeys(
                        (syn_word, _normalize_key(syn_word, detected))
                    ):
                        if fkey and (fkey, lemma) not in seen_forms:
                            seen_forms.add((fkey, lemma))
                            form_rows.append((fkey, lemma))
            if len(form_rows) >= _BATCH_SIZE:
                _insert_batches(conn, entry_rows, form_rows)

    _insert_batches(conn, entry_rows, form_rows)

    return {
        "format": "stardict",
        "name": name,
        "source_name": name,
        "title": bookname,
        "author": author,
        "description": description,
        "revision": revision,
        "source_lang": src_lang,
        "target_langs": "[]",
        "entry_count": str(entry_count),
    }


# ---------------------------------------------------------------------------
# MDict (.mdx / .mdd) v1.2 & v2.0 pure-Python parser
# ---------------------------------------------------------------------------


def _mdict_fast_decrypt(data: bytes, key: bytes) -> bytes:
    buf = bytearray(data)
    previous = 0x36
    klen = len(key)
    for i in range(len(buf)):
        b = buf[i]
        t = ((b >> 4) | (b << 4)) & 0xFF
        t = t ^ previous ^ (i & 0xFF) ^ key[i % klen]
        previous = b
        buf[i] = t
    return bytes(buf)


def _mdict_decompress_block(block: bytes) -> bytes:
    if len(block) < 8:
        raise ValueError("MDict 压缩块过短")
    comp_type = block[:4]
    adler = struct.unpack(">I", block[4:8])[0]
    payload = block[8:]
    if comp_type == b"\x00\x00\x00\x00":
        decomp = payload
    elif comp_type == b"\x01\x00\x00\x00":
        decomp = _lzo1x_decompress(payload, 0)
    elif comp_type == b"\x02\x00\x00\x00":
        decomp = zlib.decompress(payload)
    else:
        raise ValueError(f"未知 MDict 压缩类型: {comp_type!r}")
    if (zlib.adler32(decomp) & 0xFFFFFFFF) != adler:
        raise ValueError("MDict 数据块 Adler32 校验失败")
    return decomp


def _mdict_normalize_encoding(raw_enc: str, *, is_mdd: bool) -> str:
    if is_mdd:
        return "utf-16-le"
    enc = str(raw_enc or "UTF-8").strip().upper()
    if enc in ("UTF-16", "UTF-16LE", "UTF16"):
        return "utf-16-le"
    if enc in ("GBK", "GB2312", "GB18030"):
        return "gb18030"
    if enc in ("BIG5", "BIG-5"):
        return "big5"
    return "utf-8"


def _parse_mdict_header_attrs(header_text: str) -> dict[str, str]:
    attrs: dict[str, str] = {}
    for k, v in re.findall(r'([A-Za-z0-9_]+)\s*=\s*"([^"]*)"', header_text):
        attrs[k] = html.unescape(v)
    return attrs


class _MDictReader:
    """Streaming pure-Python MDict v1.2 / v2.0 parser for .mdx and .mdd."""

    def __init__(self, path: Path, *, is_mdd: bool = False) -> None:
        self.path = path
        self.is_mdd = is_mdd
        self._fp = path.open("rb")
        self.header: dict[str, str] = {}
        self.version = 2.0
        self.encoding = "utf-16-le" if is_mdd else "utf-8"
        self.encrypt = 0
        self.num_fmt = ">Q"
        self.num_width = 8
        self.key_entries: list[tuple[int, str]] = []
        self.record_blocks: list[tuple[int, int, int, int]] = []  # (file_off, comp_sz, decomp_sz, decomp_start)
        self.total_record_decomp_size = 0
        self._parse_structure()

    def close(self) -> None:
        self._fp.close()

    def __enter__(self) -> "_MDictReader":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()

    def _read_exact(self, n: int) -> bytes:
        data = self._fp.read(n)
        if len(data) != n:
            raise ValueError(f"MDict 文件读取截断（期望 {n} 字节，实际 {len(data)}）")
        return data

    def _read_num(self, buf: bytes, pos: int) -> tuple[int, int]:
        val = struct.unpack(self.num_fmt, buf[pos : pos + self.num_width])[0]
        return val, pos + self.num_width

    def _parse_structure(self) -> None:
        header_len = struct.unpack(">I", self._read_exact(4))[0]
        if header_len <= 0 or header_len > 10 * 1024 * 1024:
            raise ValueError("MDict 头部长度非法")
        header_bytes = self._read_exact(header_len)
        adler = struct.unpack(">I", self._read_exact(4))[0]
        if (zlib.adler32(header_bytes) & 0xFFFFFFFF) != adler:
            raise ValueError("MDict 头部 Adler32 校验失败")

        header_text = header_bytes.decode("utf-16-le", errors="replace").rstrip("\x00")
        self.header = _parse_mdict_header_attrs(header_text)

        ver_str = self.header.get("GeneratedByEngineVersion", "2.0").strip()
        try:
            self.version = float(ver_str)
        except ValueError:
            self.version = 2.0

        if self.version < 2.0:
            self.num_fmt = ">I"
            self.num_width = 4
        else:
            self.num_fmt = ">Q"
            self.num_width = 8

        self.encoding = _mdict_normalize_encoding(
            self.header.get("Encoding", "UTF-8"), is_mdd=self.is_mdd
        )
        enc_raw = self.header.get("Encrypted", "0").strip().lower()
        if enc_raw in ("", "0", "no", "false"):
            self.encrypt = 0
        elif enc_raw in ("1", "yes", "true"):
            self.encrypt = 1
        else:
            try:
                self.encrypt = int(enc_raw)
            except ValueError:
                self.encrypt = 0

        if self.encrypt & 1:
            raise ValueError("不支持带设备注册码加密 (Encrypted=1) 的 MDX/MDD 文件")

        # --- Key section header ---
        if self.version < 2.0:
            kh_bytes = self._read_exact(16)
            num_key_blocks, num_entries, key_info_size, key_block_size = struct.unpack(
                ">4I", kh_bytes
            )
            key_info_decomp_size = key_info_size
        else:
            kh_bytes = self._read_exact(40)
            kh_adler = struct.unpack(">I", self._read_exact(4))[0]
            if (zlib.adler32(kh_bytes) & 0xFFFFFFFF) != kh_adler:
                raise ValueError("MDict KeyHeader Adler32 校验失败")
            (
                num_key_blocks,
                num_entries,
                key_info_decomp_size,
                key_info_size,
                key_block_size,
            ) = struct.unpack(">5Q", kh_bytes)

        # --- Key block info ---
        key_info_raw = self._read_exact(key_info_size)
        if self.version >= 2.0:
            if len(key_info_raw) < 8:
                raise ValueError("MDict KeyBlockInfo 长度不足")
            if self.encrypt & 2:
                key = _ripemd128(key_info_raw[4:8] + struct.pack("<L", 0x3695))
                decrypted = _mdict_fast_decrypt(key_info_raw[8:], key)
                key_info_raw = key_info_raw[:8] + decrypted
            key_info = _mdict_decompress_block(key_info_raw)
        else:
            key_info = key_info_raw

        # Parse key_block_info entries
        block_infos: list[tuple[int, int]] = []
        pos = 0
        is_utf16 = self.encoding == "utf-16-le"
        unit = 2 if is_utf16 else 1
        term_units = 1 if self.version >= 2.0 else 0

        for _ in range(num_key_blocks):
            _, pos = self._read_num(key_info, pos)  # num_entries_in_block
            if self.version >= 2.0:
                first_sz = struct.unpack(">H", key_info[pos : pos + 2])[0]
                pos += 2
                pos += (first_sz + term_units) * unit
                last_sz = struct.unpack(">H", key_info[pos : pos + 2])[0]
                pos += 2
                pos += (last_sz + term_units) * unit
            else:
                first_sz = key_info[pos]
                pos += 1
                pos += (first_sz + term_units) * unit
                last_sz = key_info[pos]
                pos += 1
                pos += (last_sz + term_units) * unit
            comp_sz, pos = self._read_num(key_info, pos)
            decomp_sz, pos = self._read_num(key_info, pos)
            block_infos.append((comp_sz, decomp_sz))

        # --- Key blocks ---
        key_blocks_raw = self._read_exact(key_block_size)
        kb_pos = 0
        key_entries: list[tuple[int, str]] = []
        for comp_sz, _decomp_sz in block_infos:
            kb_decomp = _mdict_decompress_block(
                key_blocks_raw[kb_pos : kb_pos + comp_sz]
            )
            kb_pos += comp_sz
            p = 0
            klen = len(kb_decomp)
            while p < klen:
                rec_id, p = self._read_num(kb_decomp, p)
                if is_utf16:
                    end_p = p
                    while end_p + 1 < klen:
                        if kb_decomp[end_p] == 0 and kb_decomp[end_p + 1] == 0:
                            break
                        end_p += 2
                    key_text = kb_decomp[p:end_p].decode(
                        "utf-16-le", errors="replace"
                    )
                    p = end_p + 2
                else:
                    nul = kb_decomp.find(b"\x00", p)
                    if nul < 0:
                        nul = klen
                    key_text = kb_decomp[p:nul].decode(
                        self.encoding, errors="replace"
                    )
                    p = nul + 1
                key_entries.append((rec_id, key_text))

        self.key_entries = key_entries

        # --- Record section header ---
        rh_bytes = self._read_exact(4 * self.num_width)
        rpos = 0
        num_rec_blocks, rpos = self._read_num(rh_bytes, rpos)
        _, rpos = self._read_num(rh_bytes, rpos)  # num_entries
        rec_info_size, rpos = self._read_num(rh_bytes, rpos)
        _, rpos = self._read_num(rh_bytes, rpos)  # rec_total_comp_size

        rec_info_bytes = self._read_exact(rec_info_size)
        ri_pos = 0
        data_offset = self._fp.tell()
        decomp_cursor = 0
        for _ in range(num_rec_blocks):
            comp_sz, ri_pos = self._read_num(rec_info_bytes, ri_pos)
            decomp_sz, ri_pos = self._read_num(rec_info_bytes, ri_pos)
            self.record_blocks.append((data_offset, comp_sz, decomp_sz, decomp_cursor))
            data_offset += comp_sz
            decomp_cursor += decomp_sz
        self.total_record_decomp_size = decomp_cursor

    def iter_mdx_records(self) -> Iterable[tuple[str, str]]:
        """Yield (key_text, raw_html_text) streaming one record block at a time."""
        if not self.key_entries or not self.record_blocks:
            return
        # Sort key entries by record offset to iterate sequentially
        sorted_keys = sorted(self.key_entries, key=lambda kv: kv[0])
        n_keys = len(sorted_keys)
        n_blocks = len(self.record_blocks)
        b_idx = 0

        def load_block(idx: int) -> bytes:
            f_off, c_sz, _, _ = self.record_blocks[idx]
            self._fp.seek(f_off)
            return _mdict_decompress_block(self._read_exact(c_sz))

        # Precompute the next strictly larger offset for each unique start_off
        # so alias keys sharing the same record offset all receive the record.
        next_off_by_start: dict[int, int] = {}
        distinct_starts: list[int] = []
        for off, _ in sorted_keys:
            if not distinct_starts or distinct_starts[-1] != off:
                distinct_starts.append(off)
        for idx, off in enumerate(distinct_starts):
            next_off_by_start[off] = (
                distinct_starts[idx + 1]
                if idx + 1 < len(distinct_starts)
                else self.total_record_decomp_size
            )

        cur_block_idx = 0
        cur_block_data = load_block(0)
        cached_off = -1
        cached_text = ""

        for start_off, key_text in sorted_keys:
            end_off = next_off_by_start.get(
                start_off, self.total_record_decomp_size
            )
            if end_off <= start_off:
                continue

            if start_off == cached_off:
                yield key_text, cached_text
                continue

            while (
                cur_block_idx + 1 < n_blocks
                and start_off >= self.record_blocks[cur_block_idx + 1][3]
            ):
                cur_block_idx += 1
                cur_block_data = load_block(cur_block_idx)

            b_start = self.record_blocks[cur_block_idx][3]
            b_end = b_start + self.record_blocks[cur_block_idx][2]
            if end_off <= b_end:
                local_start = start_off - b_start
                local_end = end_off - b_start
                raw = cur_block_data[local_start:local_end]
            else:
                buf = bytearray(cur_block_data[start_off - b_start :])
                scan_idx = cur_block_idx
                while len(buf) < (end_off - start_off) and scan_idx + 1 < n_blocks:
                    scan_idx += 1
                    cur_block_idx = scan_idx
                    cur_block_data = load_block(cur_block_idx)
                    need = (end_off - start_off) - len(buf)
                    buf.extend(cur_block_data[:need])
                raw = bytes(buf[: end_off - start_off])

            text = raw.decode(self.encoding, errors="replace").rstrip("\x00")
            cached_off = start_off
            cached_text = text
            yield key_text, text


def _normalize_mdd_key(raw_key: str) -> str:
    key = str(raw_key or "").strip().replace("\\", "/")
    while key.startswith("./"):
        key = key[2:]
    key = key.lstrip("/")
    for prefix in ("file://", "sound://", "entry://"):
        if key.lower().startswith(prefix):
            key = key[len(prefix) :].lstrip("/")
    parts = [p for p in key.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise ValueError(f"非法 MDD 资源路径: {raw_key!r}")
    return "/".join(parts).lower()


def _index_mdd_file(
    mdd_path: Path,
    mdd_relpath: str,
    conn: sqlite3.Connection,
    block_idx_offset: int = 0,
) -> tuple[int, int]:
    """Index .mdd key offsets & block metadata without decompressing payloads."""
    with _MDictReader(mdd_path, is_mdd=True) as reader:
        block_rows: list[tuple[Any, ...]] = []
        for idx, (f_off, c_sz, d_sz, d_start) in enumerate(reader.record_blocks):
            block_rows.append((
                block_idx_offset + idx,
                mdd_relpath,
                f_off,
                c_sz,
                d_sz,
                d_start,
            ))
        if block_rows:
            conn.executemany(
                "INSERT INTO mdd_blocks("
                "block_idx, mdd_relpath, file_offset, comp_size, decomp_size, decomp_start"
                ") VALUES(?,?,?,?,?,?)",
                block_rows,
            )

        sorted_keys = sorted(reader.key_entries, key=lambda kv: kv[0])
        distinct_starts: list[int] = []
        for off, _ in sorted_keys:
            if not distinct_starts or distinct_starts[-1] != off:
                distinct_starts.append(off)
        next_off_by_start = {
            off: (
                distinct_starts[idx + 1]
                if idx + 1 < len(distinct_starts)
                else reader.total_record_decomp_size
            )
            for idx, off in enumerate(distinct_starts)
        }
        asset_rows: list[tuple[Any, ...]] = []
        asset_count = 0
        for start_off, raw_key in sorted_keys:
            end_off = next_off_by_start.get(
                start_off, reader.total_record_decomp_size
            )
            size = max(0, end_off - start_off)
            if size <= 0:
                continue
            try:
                norm_key = _normalize_mdd_key(raw_key)
            except ValueError:
                continue
            if not norm_key:
                continue
            asset_rows.append((norm_key, raw_key, mdd_relpath, start_off, size))
            asset_count += 1
            if len(asset_rows) >= _BATCH_SIZE:
                conn.executemany(
                    "INSERT OR REPLACE INTO mdd_assets("
                    "key_norm, key_orig, mdd_relpath, offset, size"
                    ") VALUES(?,?,?,?,?)",
                    asset_rows,
                )
                asset_rows.clear()
                conn.commit()
        if asset_rows:
            conn.executemany(
                "INSERT OR REPLACE INTO mdd_assets("
                "key_norm, key_orig, mdd_relpath, offset, size"
                ") VALUES(?,?,?,?,?)",
                asset_rows,
            )
        conn.commit()
        return asset_count, block_idx_offset + len(reader.record_blocks)


def _resolve_mdx_redirects(conn: sqlite3.Connection) -> None:
    """Resolve @@@LINK= / @LINK= redirects up to max depth 3 (cycle-safe)."""
    redirect_rows = list(
        conn.execute(
            "SELECT id, headword, definition_text FROM entries "
            "WHERE definition_text LIKE '%LINK=%'"
        )
    )
    if not redirect_rows:
        return

    updates: list[tuple[str, str, str, int]] = []
    for row_id, headword, def_text in redirect_rows:
        m = _LINK_REDIRECT_RE.match(def_text or "")
        if not m:
            continue
        target = _clean_text(m.group(1))
        visited = {str(headword)}
        resolved: sqlite3.Row | None = None

        cur_target = target
        for _ in range(_MAX_REDIRECT_DEPTH):
            if not cur_target or cur_target in visited:
                break
            visited.add(cur_target)
            norm_t = _normalize_key(cur_target)
            cand = conn.execute(
                "SELECT headword, definition_html, definition_text, sections_json "
                "FROM entries WHERE headword = ? OR normalized = ? "
                "ORDER BY CASE WHEN headword = ? THEN 0 ELSE 1 END, id ASC LIMIT 1",
                (cur_target, norm_t, cur_target),
            ).fetchone()
            if cand is None:
                break
            cand_text = str(cand[2] or "")
            next_m = _LINK_REDIRECT_RE.match(cand_text)
            if next_m:
                cur_target = _clean_text(next_m.group(1))
                continue
            resolved = cand
            break

        if resolved is not None:
            updates.append((
                str(resolved[1] or ""),
                str(resolved[2] or ""),
                str(resolved[3] or "[]"),
                int(row_id),
            ))

    if updates:
        conn.executemany(
            "UPDATE entries SET definition_html=?, definition_text=?, sections_json=? "
            "WHERE id=?",
            updates,
        )
        conn.commit()


def _parse_mdx_and_mdds(
    mdx_path: Path,
    mdd_paths: list[Path],
    dict_root: Path,
    conn: sqlite3.Connection,
    *,
    source_lang_override: str = "",
    custom_name: str = "",
) -> dict[str, Any]:
    with _MDictReader(mdx_path, is_mdd=False) as reader:
        title = _clean_text(reader.header.get("Title") or "")
        name = custom_name.strip() or title or mdx_path.stem
        author = _clean_text(reader.header.get("Author") or "")
        raw_desc = _clean_text(reader.header.get("Description") or "")
        _, description = sanitize_html(raw_desc)
        revision = _clean_text(reader.header.get("CreationDate") or "")
        src_lang = source_lang_override.strip().lower()

        entry_rows: list[tuple[Any, ...]] = []
        form_rows: list[tuple[str, str]] = []
        seen_forms: set[tuple[str, str]] = set()
        entry_count = 0

        for key_text, raw_record in reader.iter_mdx_records():
            headword = _clean_text(key_text)
            if not headword:
                continue

            link_m = _LINK_REDIRECT_RE.match(raw_record.strip())
            if link_m:
                target = _clean_text(link_m.group(1))
                def_html = ""
                def_text = f"@@@LINK={target}"
                sections_json = "[]"
            else:
                def_html, def_text = sanitize_html(raw_record)
                if not def_text and not def_html:
                    continue
                sections = _make_sections(name, "", def_text)
                sections_json = json.dumps(sections, ensure_ascii=False)

            detected = src_lang or _detect_lang(headword)
            norm = _normalize_key(headword, detected)
            entry_rows.append((
                headword,
                norm,
                "",
                "[]",
                "",
                "",
                def_html,
                def_text,
                sections_json,
            ))
            entry_count += 1

            if norm and norm != headword and (norm, headword) not in seen_forms:
                seen_forms.add((norm, headword))
                form_rows.append((norm, headword))

            if len(entry_rows) >= _BATCH_SIZE:
                _insert_batches(conn, entry_rows, form_rows)

        _insert_batches(conn, entry_rows, form_rows)

    _resolve_mdx_redirects(conn)

    mdd_count = 0
    block_off = 0
    for mdd_path in mdd_paths:
        if mdd_path.is_file():
            rel = mdd_path.resolve().relative_to(dict_root.resolve()).as_posix()
            added, block_off = _index_mdd_file(mdd_path, rel, conn, block_off)
            mdd_count += added

    return {
        "format": "mdx",
        "name": name,
        "source_name": name,
        "title": title or name,
        "author": author,
        "description": description[:500],
        "revision": revision,
        "source_lang": src_lang,
        "target_langs": "[]",
        "entry_count": str(entry_count),
        "mdd_count": str(mdd_count),
        "has_mdd": "1" if mdd_count > 0 else "0",
    }


# ---------------------------------------------------------------------------
# Import orchestration & public API
# ---------------------------------------------------------------------------


def _build_meta_summary(meta: dict[str, str], dict_dir: Path) -> dict[str, Any]:
    try:
        target_langs = json.loads(meta.get("target_langs") or "[]")
        if not isinstance(target_langs, list):
            target_langs = []
    except ValueError:
        target_langs = []
    return {
        "dict_id": meta.get("dict_id", dict_dir.name),
        "format": meta.get("format", ""),
        "name": meta.get("name", dict_dir.name),
        "source_name": meta.get("source_name", meta.get("name", dict_dir.name)),
        "title": meta.get("title", meta.get("name", "")),
        "author": meta.get("author", ""),
        "description": meta.get("description", ""),
        "revision": meta.get("revision", ""),
        "source_lang": meta.get("source_lang", ""),
        "target_langs": target_langs,
        "entry_count": int(meta.get("entry_count") or 0),
        "has_mdd": meta.get("has_mdd") == "1",
        "mdd_count": int(meta.get("mdd_count") or 0),
        "source_filename": meta.get("source_filename", ""),
        "content_hash": meta.get("content_hash", ""),
        "created_at": int(meta.get("created_at") or 0),
        "dir_path": str(dict_dir),
        "index_db_path": str(dict_dir / "index.db"),
    }


def _find_extracted_files(root: Path, suffix: str) -> list[Path]:
    return sorted(
        p for p in root.rglob("*")
        if p.is_file() and p.name.lower().endswith(suffix)
    )


def _import_from_folder_payload(
    data_dir: Path,
    source_path: Path,
    *,
    content_hash: str,
    source_lang: str = "",
    target_langs: list[str] | None = None,
    custom_name: str = "",
) -> dict[str, Any]:
    """Import from an unpacked directory or single file with sibling files."""
    if source_path.is_file():
        lower = source_path.name.lower()
        base_dir = source_path.parent
    else:
        lower = ""
        base_dir = source_path

    ifo_files = _find_extracted_files(base_dir, ".ifo") if source_path.is_dir() else (
        [source_path] if lower.endswith(".ifo") else []
    )
    mdx_files = _find_extracted_files(base_dir, ".mdx") if source_path.is_dir() else (
        [source_path] if lower.endswith(".mdx") else []
    )

    if not ifo_files and not mdx_files:
        raise ValueError("未找到可识别的词典文件（支持 Yomitan .zip、StarDict .ifo、MDict .mdx）")

    name_hint = custom_name or (mdx_files[0].stem if mdx_files else ifo_files[0].stem)
    dict_id = _make_dict_id(name_hint, content_hash)
    target_dir = _dict_dir(data_dir, dict_id)
    staging_dir = imports_dir(data_dir) / f".tmp_{dict_id.replace(':', '_')}_{os.getpid()}"
    if staging_dir.exists():
        shutil.rmtree(staging_dir, ignore_errors=True)
    staging_dir.mkdir(parents=True, exist_ok=True)
    raw_dir = staging_dir / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)

    try:
        db_path = staging_dir / "index.db"
        with closing(_init_index_db(db_path)) as conn:
            if mdx_files:
                src_mdx = mdx_files[0]
                dst_mdx = raw_dir / src_mdx.name
                shutil.copy2(src_mdx, dst_mdx)
                dst_mdds: list[Path] = []
                # Find companion .mdd files (exact stem or stem.N.mdd)
                stem_l = src_mdx.stem.lower()
                for cand in sorted(src_mdx.parent.iterdir()):
                    if cand.is_file() and cand.name.lower().endswith(".mdd"):
                        if cand.stem.lower() == stem_l or cand.stem.lower().startswith(stem_l + "."):
                            dst_mdd = raw_dir / cand.name
                            shutil.copy2(cand, dst_mdd)
                            dst_mdds.append(dst_mdd)
                meta = _parse_mdx_and_mdds(
                    dst_mdx,
                    dst_mdds,
                    staging_dir,
                    conn,
                    source_lang_override=source_lang,
                    custom_name=custom_name,
                )
            else:
                src_ifo = ifo_files[0]
                src_idx, src_dict, src_syn = _find_stardict_siblings(src_ifo)
                dst_ifo = raw_dir / src_ifo.name
                shutil.copy2(src_ifo, dst_ifo)
                shutil.copy2(src_idx, raw_dir / src_idx.name)
                shutil.copy2(src_dict, raw_dir / src_dict.name)
                if src_syn is not None:
                    shutil.copy2(src_syn, raw_dir / src_syn.name)
                meta = _parse_stardict(
                    dst_ifo,
                    conn,
                    source_lang_override=source_lang,
                    custom_name=custom_name,
                )

            if target_langs is not None:
                meta["target_langs"] = json.dumps(
                    [str(x).strip().lower() for x in target_langs if str(x).strip()],
                    ensure_ascii=False,
                )
            meta.update({
                "dict_id": dict_id,
                "source_filename": source_path.name,
                "content_hash": content_hash,
                "created_at": str(int(time.time())),
            })
            _finalize_index_db(conn, meta)

        if target_dir.exists():
            shutil.rmtree(target_dir)
        target_dir.parent.mkdir(parents=True, exist_ok=True)
        os.replace(staging_dir, target_dir)
        return _build_meta_summary(meta, target_dir)
    except Exception:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise


def import_uploaded_file(
    data_dir: Path,
    filename: str,
    raw_bytes: bytes,
    *,
    source_lang: str = "",
    target_langs: list[str] | None = None,
    custom_name: str = "",
) -> dict[str, Any]:
    """Import an uploaded dictionary file (.zip, .tar.gz, .tgz, .mdx)."""
    data_path = Path(data_dir)
    imports_dir(data_path).mkdir(parents=True, exist_ok=True)

    safe_name = Path(str(filename or "upload").replace("\\", "/")).name
    if not safe_name:
        safe_name = "upload"
    lower_name = safe_name.lower()
    if not raw_bytes:
        raise ValueError("上传的词典文件为空")

    content_hash = hashlib.sha256(raw_bytes).hexdigest()

    # 1. ZIP archive: Yomitan, packaged StarDict, or packaged MDX/MDD
    if lower_name.endswith(".zip"):
        try:
            zf = zipfile.ZipFile(io.BytesIO(raw_bytes))
        except zipfile.BadZipFile as exc:
            raise ValueError("无效的 ZIP 词典压缩包") from exc

        with zf:
            members = _validate_zip_entries_only(zf)
            has_yomitan_index = any(
                k == "index.json" or (k.endswith("/index.json") and k.count("/") == 1)
                for k in members
            )
            has_term_bank = any(
                re.search(r"(?:^|/)term_bank_\d+\.json$", k) for k in members
            )
            if has_yomitan_index and has_term_bank:
                name_hint = custom_name or Path(safe_name).stem
                dict_id = _make_dict_id(name_hint, content_hash)
                target_dir = _dict_dir(data_path, dict_id)
                staging_dir = (
                    imports_dir(data_path)
                    / f".tmp_{dict_id.replace(':', '_')}_{os.getpid()}"
                )
                if staging_dir.exists():
                    shutil.rmtree(staging_dir, ignore_errors=True)
                staging_dir.mkdir(parents=True, exist_ok=True)
                try:
                    raw_zip_path = staging_dir / safe_name
                    raw_zip_path.write_bytes(raw_bytes)
                    db_path = staging_dir / "index.db"
                    with closing(_init_index_db(db_path)) as conn:
                        meta = _parse_yomitan_zip(
                            zf,
                            members,
                            conn,
                            source_lang_override=source_lang,
                            custom_name=custom_name,
                        )
                        if target_langs is not None:
                            meta["target_langs"] = json.dumps(
                                [
                                    str(x).strip().lower()
                                    for x in target_langs
                                    if str(x).strip()
                                ],
                                ensure_ascii=False,
                            )
                        meta.update({
                            "dict_id": dict_id,
                            "source_filename": safe_name,
                            "content_hash": content_hash,
                            "created_at": str(int(time.time())),
                            "has_mdd": "0",
                            "mdd_count": "0",
                        })
                        _finalize_index_db(conn, meta)
                    if target_dir.exists():
                        shutil.rmtree(target_dir)
                    target_dir.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(staging_dir, target_dir)
                    return _build_meta_summary(meta, target_dir)
                except Exception:
                    shutil.rmtree(staging_dir, ignore_errors=True)
                    raise

            # Non-Yomitan ZIP -> safely extract to temp staging and import StarDict/MDX
            extract_tmp = (
                imports_dir(data_path) / f".extract_{content_hash[:12]}_{os.getpid()}"
            )
            if extract_tmp.exists():
                shutil.rmtree(extract_tmp, ignore_errors=True)
            try:
                _safe_extract_zip(zf, extract_tmp)
                return _import_from_folder_payload(
                    data_path,
                    extract_tmp,
                    content_hash=content_hash,
                    source_lang=source_lang,
                    target_langs=target_langs,
                    custom_name=custom_name or Path(safe_name).stem,
                )
            finally:
                shutil.rmtree(extract_tmp, ignore_errors=True)

    # 2. .tar.gz / .tgz archive (StarDict or MDX/MDD)
    if lower_name.endswith((".tar.gz", ".tgz")):
        extract_tmp = (
            imports_dir(data_path) / f".extract_{content_hash[:12]}_{os.getpid()}"
        )
        if extract_tmp.exists():
            shutil.rmtree(extract_tmp, ignore_errors=True)
        try:
            with tarfile.open(fileobj=io.BytesIO(raw_bytes), mode="r:gz") as tf:
                _safe_extract_tar(tf, extract_tmp)
            stem = safe_name[:-7] if lower_name.endswith(".tar.gz") else Path(safe_name).stem
            return _import_from_folder_payload(
                data_path,
                extract_tmp,
                content_hash=content_hash,
                source_lang=source_lang,
                target_langs=target_langs,
                custom_name=custom_name or stem,
            )
        except tarfile.TarError as exc:
            raise ValueError("无效的 tar.gz 词典压缩包") from exc
        finally:
            shutil.rmtree(extract_tmp, ignore_errors=True)

    # 3. Standalone .mdx upload
    if lower_name.endswith(".mdx"):
        extract_tmp = (
            imports_dir(data_path) / f".extract_{content_hash[:12]}_{os.getpid()}"
        )
        if extract_tmp.exists():
            shutil.rmtree(extract_tmp, ignore_errors=True)
        try:
            extract_tmp.mkdir(parents=True, exist_ok=True)
            mdx_file = extract_tmp / safe_name
            mdx_file.write_bytes(raw_bytes)
            return _import_from_folder_payload(
                data_path,
                mdx_file,
                content_hash=content_hash,
                source_lang=source_lang,
                target_langs=target_langs,
                custom_name=custom_name,
            )
        finally:
            shutil.rmtree(extract_tmp, ignore_errors=True)

    raise ValueError(
        "不支持的词典文件格式（支持 Yomitan .zip、StarDict .zip/.tar.gz、MDict .mdx）"
    )


def _hash_file_and_siblings(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fp:
        while True:
            chunk = fp.read(65536)
            if not chunk:
                break
            h.update(chunk)
    if path.name.lower().endswith(".mdx"):
        stem_l = path.stem.lower()
        for cand in sorted(path.parent.iterdir()):
            if cand.is_file() and cand.name.lower().endswith(".mdd"):
                if cand.stem.lower() == stem_l or cand.stem.lower().startswith(stem_l + "."):
                    h.update(cand.name.encode("utf-8"))
                    h.update(str(cand.stat().st_size).encode("utf-8"))
    return h.hexdigest()


def scan_import_folder(data_dir: Path) -> list[dict[str, Any]]:
    """Scan ``imports/dropin/`` and auto-import .mdx, .ifo, .zip, .tar.gz files."""
    data_path = Path(data_dir)
    dropin = _dropin_dir(data_path)
    dropin.mkdir(parents=True, exist_ok=True)

    existing_hashes = {
        item.get("content_hash"): item
        for item in list_imported_dicts(data_path)
        if item.get("content_hash")
    }

    imported: list[dict[str, Any]] = []
    candidates = sorted(
        p for p in dropin.rglob("*")
        if p.is_file()
        and p.name.lower().endswith((".mdx", ".ifo", ".zip", ".tar.gz", ".tgz"))
    )
    for file_path in candidates:
        lower = file_path.name.lower()
        if lower.endswith((".zip", ".tar.gz", ".tgz")):
            raw_bytes = file_path.read_bytes()
            digest = hashlib.sha256(raw_bytes).hexdigest()
            if digest in existing_hashes:
                continue
            item = import_uploaded_file(data_path, file_path.name, raw_bytes)
            existing_hashes[digest] = item
            imported.append(item)
        else:
            digest = _hash_file_and_siblings(file_path)
            if digest in existing_hashes:
                continue
            item = _import_from_folder_payload(
                data_path,
                file_path,
                content_hash=digest,
            )
            existing_hashes[digest] = item
            imported.append(item)

    return imported


def list_imported_dicts(data_dir: Path) -> list[dict[str, Any]]:
    """List all imported local dictionaries and their metadata."""
    root = imports_dir(data_dir)
    if not root.is_dir():
        return []
    results: list[dict[str, Any]] = []
    for sub in sorted(root.iterdir()):
        if not sub.is_dir() or not _DICT_ID_RE.match(sub.name):
            continue
        db_path = sub / "index.db"
        if not db_path.is_file():
            continue
        try:
            uri = db_path.resolve().as_uri() + "?mode=ro"
            with closing(sqlite3.connect(uri, uri=True, timeout=2)) as conn:
                rows = conn.execute("SELECT key, value FROM meta").fetchall()
                meta = {str(k): str(v) for k, v in rows}
                results.append(_build_meta_summary(meta, sub))
        except sqlite3.Error:
            continue
    return results


def delete_imported_dict(data_dir: Path, dict_id: str) -> bool:
    """Delete an imported dictionary directory and index."""
    try:
        target = _dict_dir(data_dir, dict_id)
    except ValueError:
        return False
    if not target.is_dir():
        return False
    shutil.rmtree(target)
    return True


def _decode_json_list(raw: str) -> list[Any]:
    try:
        val = json.loads(raw or "[]")
        return val if isinstance(val, list) else []
    except ValueError:
        return []


def lookup_imported_dict(
    data_dir: Path,
    dict_id: str,
    word: str,
    candidates: list[str],
    source_lang: str,
) -> list[dict[str, Any]]:
    """Look up a word/candidates in an imported dictionary's index.db."""
    query = str(word or "").strip()
    if not query:
        return []
    try:
        target = _dict_dir(data_dir, dict_id)
    except ValueError:
        return []
    db_path = target / "index.db"
    if not db_path.is_file():
        return []

    raw_inputs = [query]
    seen = {query}
    for cand in (candidates or ()):
        if isinstance(cand, str):
            c = cand.strip()
            if c and c not in seen:
                seen.add(c)
                raw_inputs.append(c)
        if len(raw_inputs) >= 24:
            break

    clean_inputs = [_strip_trailing_punct(x) or x for x in raw_inputs]
    lang_hint = str(source_lang or "").strip().lower()

    try:
        uri = db_path.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=2)) as conn:
            conn.row_factory = sqlite3.Row
            meta_rows = conn.execute("SELECT key, value FROM meta").fetchall()
            meta = {str(r["key"]): str(r["value"]) for r in meta_rows}
            eff_lang = lang_hint or meta.get("source_lang") or _detect_lang(query)
            source_name = meta.get("source_name") or meta.get("name") or dict_id

            norm_inputs = [_normalize_key(x, eff_lang) for x in clean_inputs]
            ja_norm_inputs = [
                _normalize_key(x, "ja") if _KANA_RE.search(x) else _normalize_key(x, eff_lang)
                for x in clean_inputs
            ]
            exact_keys = list(dict.fromkeys([*raw_inputs, *clean_inputs]))
            norm_keys = list(dict.fromkeys([*norm_inputs, *ja_norm_inputs]))
            reading_keys = list(dict.fromkeys([*exact_keys, *norm_keys]))

            p_exact = ",".join("?" for _ in exact_keys)
            p_norm = ",".join("?" for _ in norm_keys)
            p_read = ",".join("?" for _ in reading_keys)

            rows = list(
                conn.execute(
                    "SELECT id, headword, normalized, reading, readings_json, "
                    "pitch, pos, definition_html, definition_text, sections_json "
                    "FROM entries "
                    f"WHERE headword IN ({p_exact}) "
                    f"OR normalized IN ({p_norm}) "
                    f"OR reading IN ({p_read}) "
                    "LIMIT 128",
                    (*exact_keys, *norm_keys, *reading_keys),
                )
            )

            # Check forms table (synonyms, readings, normalized variants)
            form_keys = list(dict.fromkeys([*exact_keys, *norm_keys]))
            p_form = ",".join("?" for _ in form_keys)
            form_rows = list(
                conn.execute(
                    f"SELECT form, lemma FROM forms WHERE form IN ({p_form}) LIMIT 64",
                    form_keys,
                )
            )
            if form_rows:
                lemmas = list(dict.fromkeys(str(r["lemma"]) for r in form_rows if r["lemma"]))
                if lemmas:
                    p_lem = ",".join("?" for _ in lemmas)
                    rows.extend(
                        conn.execute(
                            "SELECT id, headword, normalized, reading, readings_json, "
                            "pitch, pos, definition_html, definition_text, sections_json "
                            f"FROM entries WHERE headword IN ({p_lem}) LIMIT 64",
                            lemmas,
                        )
                    )

            if not rows:
                return []

            primary_raw = raw_inputs[0]
            primary_clean = clean_inputs[0]
            primary_norm = norm_inputs[0]
            primary_ja = ja_norm_inputs[0]

            ranked: dict[int, tuple[int, sqlite3.Row]] = {}
            readings_by_headword: dict[str, list[str]] = {}
            for row in rows:
                hw = str(row["headword"] or "")
                rd = str(row["reading"] or "")
                rlist = readings_by_headword.setdefault(hw, [])
                if rd and rd not in rlist:
                    rlist.append(rd)
                for extra_r in _decode_json_list(str(row["readings_json"] or "[]")):
                    rs = str(extra_r or "").strip()
                    if rs and rs not in rlist:
                        rlist.append(rs)

                norm = str(row["normalized"] or "")
                if hw == primary_raw:
                    prio = 0
                elif hw == primary_clean:
                    prio = 1
                elif norm in (primary_norm, primary_ja):
                    prio = 2
                elif rd in (primary_raw, primary_clean, primary_norm, primary_ja):
                    prio = 3
                elif hw in exact_keys:
                    prio = 10
                elif norm in norm_keys:
                    prio = 11
                elif rd in reading_keys:
                    prio = 12
                else:
                    prio = 20

                rid = int(row["id"])
                if rid not in ranked or prio < ranked[rid][0]:
                    ranked[rid] = (prio, row)

            ordered = sorted(ranked.values(), key=lambda pair: (pair[0], int(pair[1]["id"])))
            matched_hws = list(
                dict.fromkeys(str(r["headword"] or "") for _, r in ordered[:_MAX_LOOKUP_RESULTS])
            )
            if matched_hws:
                p_hw = ",".join("?" for _ in matched_hws)
                for rrow in conn.execute(
                    f"SELECT headword, reading, readings_json FROM entries WHERE headword IN ({p_hw})",
                    matched_hws,
                ):
                    hw = str(rrow["headword"] or "")
                    rlist = readings_by_headword.setdefault(hw, [])
                    rd = str(rrow["reading"] or "")
                    if rd and rd not in rlist:
                        rlist.append(rd)
                    for extra_r in _decode_json_list(str(rrow["readings_json"] or "[]")):
                        rs = str(extra_r or "").strip()
                        if rs and rs not in rlist:
                            rlist.append(rs)

            out: list[dict[str, Any]] = []
            for _, row in ordered[:_MAX_LOOKUP_RESULTS]:
                hw = str(row["headword"] or "")
                rd = str(row["reading"] or "")
                readings = list(readings_by_headword.get(hw) or [])
                if rd and rd not in readings:
                    readings.insert(0, rd)
                sections = _decode_json_list(str(row["sections_json"] or "[]"))
                out.append({
                    "headword": hw,
                    "reading": rd,
                    "readings": readings,
                    "pitch": str(row["pitch"] or ""),
                    "pos": str(row["pos"] or ""),
                    "sections": sections,
                    "html_content": str(row["definition_html"] or ""),
                    "definition_text": str(row["definition_text"] or ""),
                    "source_name": source_name,
                    "dict_id": dict_id,
                })
            return out
    except sqlite3.Error:
        return []


def read_mdd_asset(
    data_dir: Path,
    dict_id: str,
    asset_path: str,
) -> tuple[bytes, str] | None:
    """Stream-read a single resource (image/audio/css) from an imported .mdd."""
    try:
        target = _dict_dir(data_dir, dict_id)
        norm_key = _normalize_mdd_key(asset_path)
    except ValueError:
        return None
    if not norm_key:
        return None

    db_path = target / "index.db"
    if not db_path.is_file():
        return None

    try:
        uri = db_path.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=2)) as conn:
            conn.row_factory = sqlite3.Row
            asset = conn.execute(
                "SELECT mdd_relpath, offset, size FROM mdd_assets WHERE key_norm = ? LIMIT 1",
                (norm_key,),
            ).fetchone()
            if asset is None:
                return None
            mdd_rel = str(asset["mdd_relpath"])
            offset = int(asset["offset"])
            size = int(asset["size"])
            if size <= 0:
                return None

            mdd_file = (target / mdd_rel).resolve()
            if not mdd_file.is_relative_to(target.resolve()) or not mdd_file.is_file():
                return None

            blocks = list(
                conn.execute(
                    "SELECT file_offset, comp_size, decomp_size, decomp_start "
                    "FROM mdd_blocks "
                    "WHERE mdd_relpath = ? "
                    "AND decomp_start < ? "
                    "AND (decomp_start + decomp_size) > ? "
                    "ORDER BY block_idx ASC",
                    (mdd_rel, offset + size, offset),
                )
            )
            if not blocks:
                return None

            buf = bytearray()
            with mdd_file.open("rb") as fp:
                for blk in blocks:
                    fp.seek(int(blk["file_offset"]))
                    comp = fp.read(int(blk["comp_size"]))
                    decomp = _mdict_decompress_block(comp)
                    b_start = int(blk["decomp_start"])
                    local_start = max(0, offset - b_start)
                    local_end = min(len(decomp), (offset + size) - b_start)
                    if local_end > local_start:
                        buf.extend(decomp[local_start:local_end])

            data = bytes(buf[:size])
            ext = Path(norm_key).suffix.lower()
            mime = _EXTRA_MIME_TYPES.get(ext) or mimetypes.guess_type(norm_key)[0] or "application/octet-stream"
            return data, mime
    except (sqlite3.Error, OSError, ValueError):
        return None
