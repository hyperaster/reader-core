import codecs
import html
import io
import mimetypes
import posixpath
import re
import threading
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote

from lxml import etree, html as lxml_html
from PIL import Image

_CHAPTER_HEADING_RE = re.compile(
    r"^\s*(?:第[零一二三四五六七八九十百千万两0-9]{1,8}[章节回卷部集篇讲][^\n]{0,40}|"
    r"Chapter\s+\d+[^\n]{0,40}|CHAPTER\s+\d+[^\n]{0,40}|"
    r"序章[^\n]{0,30}|楔子[^\n]{0,30}|尾声[^\n]{0,30}|番外[^\n]{0,30})\s*$",
    re.M,
)

_ISBN_RE = re.compile(r"(?:97[89][\-\s]?)?\d[\-\s]?\d{2,5}[\-\s]?\d{2,7}[\-\s]?[\dXx]")
_PDF_GARBAGE_AUTHOR_RE = re.compile(
    r"(camscanner|扫描全能王|adobe|microsoft|wps|calibre|foxit|acrobat|indesign|phantompdf|unknown|admin|user|lenovo|hp\b)",
    re.I,
)
_PDF_GARBAGE_TITLE_RE = re.compile(
    r"(^microsoft word|^untitled|^document\d*|^scan\d*|camscanner|\.docx?$|\.pdf$|\.pptx?$|^slide\s*\d+)",
    re.I,
)

_epub_cache_lock = threading.Lock()
_epub_cache: dict[tuple[str, float, int], dict[str, Any]] = {}
_txt_cache_lock = threading.Lock()
_txt_cache: dict[tuple[str, float, int], list[dict[str, str]]] = {}
_pdfium_lock = threading.Lock()

_UNSAFE_TAGS_XPATH = (
    ".//script|.//iframe|.//object|.//embed|.//form|.//input|.//button|.//textarea|"
    ".//style|.//link|.//meta|.//base|.//applet|.//noscript|"
    ".//*[local-name()='script']|.//*[local-name()='animate']|.//*[local-name()='set']|"
    ".//*[local-name()='foreignObject']"
)


def detect_script_language(text: str) -> str:
    """Detect ZH / JA / EN from title or text content."""
    s = (text or "").strip()
    if not s:
        return ""
    kana = sum(1 for c in s if ("\u3040" <= c <= "\u30ff") or ("\uff66" <= c <= "\uff9f"))
    if kana >= 2:
        return "JA"
    han = sum(1 for c in s if "\u4e00" <= c <= "\u9fff")
    latin = sum(1 for c in s if ("a" <= c.lower() <= "z"))
    if han >= 2:
        return "ZH"
    if latin >= 3:
        return "EN"
    if han >= 1:
        return "ZH"
    return ""


def normalize_lang_code(raw: str) -> str:
    v = (raw or "").strip().lower()
    if not v:
        return ""
    if v.startswith(("zh", "chi", "zho", "cn")):
        return "ZH"
    if v.startswith(("ja", "jp", "jpn")):
        return "JA"
    if v.startswith(("en", "eng")):
        return "EN"
    return ""


def _extract_isbn(text: str) -> str:
    if not text:
        return ""
    for m in _ISBN_RE.finditer(text):
        digits = re.sub(r"[^0-9Xx]", "", m.group(0)).upper()
        if len(digits) in (10, 13):
            return digits
    return ""


def _parse_date_str(raw: str) -> str:
    s = (raw or "").strip()
    if not s:
        return ""
    # PDF D:20240510...
    m_pdf = re.match(r"^D:(\d{4})(\d{2})?(\d{2})?", s)
    if m_pdf:
        y = int(m_pdf.group(1))
        if 1900 <= y <= 2100:
            mo = m_pdf.group(2) or "01"
            da = m_pdf.group(3) or "01"
            return f"{y:04d}-{mo}-{da}"
    m_iso = re.search(r"(\d{4})[-/年](\d{1,2})(?:[-/月](\d{1,2}))?", s)
    if m_iso:
        y = int(m_iso.group(1))
        if 1900 <= y <= 2100:
            mo = int(m_iso.group(2))
            da = int(m_iso.group(3) or 1)
            return f"{y:04d}-{mo:02d}-{da:02d}"
    m_yr = re.search(r"\b(19\d{2}|20\d{2})\b", s)
    if m_yr:
        return m_yr.group(1)
    return ""


def _detect_txt_encoding(raw: bytes) -> str:
    if raw.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    sample = raw[:65536]
    for enc in ("utf-8", "gb18030", "big5", "shift_jis", "latin-1"):
        try:
            # Use incremental decoding with final=False so a multi-byte sequence
            # cut at the 64 KB sample boundary is buffered instead of raising.
            codecs.getincrementaldecoder(enc)("strict").decode(sample, final=False)
            return enc
        except UnicodeDecodeError:
            continue
    return "utf-8"


def parse_txt_chapters(path: Path) -> list[dict[str, str]]:
    st = path.stat()
    key = (str(path), st.st_mtime, st.st_size)
    with _txt_cache_lock:
        cached = _txt_cache.get(key)
        if cached is not None:
            return cached

    raw = path.read_bytes()
    enc = _detect_txt_encoding(raw)
    text = raw.decode(enc, errors="replace").replace("\r\n", "\n").replace("\r", "\n")

    matches = list(_CHAPTER_HEADING_RE.finditer(text))
    chapters: list[dict[str, str]] = []
    if matches:
        first_start = matches[0].start()
        if first_start > 40:
            intro = text[:first_start].strip()
            if intro:
                chapters.append({"title": "前言 / 引言", "content": intro})
        for idx, m in enumerate(matches):
            title = m.group(0).strip()
            start = m.end()
            end = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
            body = text[start:end].strip()
            chapters.append({"title": title, "content": body})
    else:
        chunk_size = 8000
        paragraphs = [p.strip() for p in text.split("\n") if p.strip()]
        buf: list[str] = []
        acc = 0
        part = 1
        for p in paragraphs:
            buf.append(p)
            acc += len(p)
            if acc >= chunk_size:
                chapters.append({"title": f"第 {part} 节", "content": "\n".join(buf)})
                buf = []
                acc = 0
                part += 1
        if buf or not chapters:
            chapters.append({"title": f"第 {part} 节" if part > 1 else "正文", "content": "\n".join(buf)})

    with _txt_cache_lock:
        if len(_txt_cache) > 128:
            _txt_cache.clear()
        _txt_cache[key] = chapters
    return chapters


def estimate_txt_pages(path: Path) -> int:
    try:
        chs = parse_txt_chapters(path)
        total_chars = sum(len(c.get("content") or "") for c in chs)
        return max(1, (total_chars + 599) // 600)
    except Exception:
        return 1


def render_txt_chapter_html(chapter: dict[str, str]) -> str:
    title = html.escape(chapter.get("title") or "")
    lines = [ln.strip() for ln in (chapter.get("content") or "").split("\n") if ln.strip()]
    paras = "".join(f"<p data-pidx='{i + 1}'>{html.escape(ln)}</p>" for i, ln in enumerate(lines))
    return f"<article class='ef-ebook-article'><h1 data-pidx='0'>{title}</h1>{paras}</article>"


_CONTENT_BLOCK_TAGS = {"p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "li"}


def _local_tag(el: Any) -> str:
    tag = getattr(el, "tag", "")
    if not isinstance(tag, str):
        return ""
    return tag.rsplit("}", 1)[-1].lower()


def _iter_content_blocks(root: Any) -> list[Any]:
    blocks: list[Any] = []
    for el in root.iter():
        t = _local_tag(el)
        if t in _CONTENT_BLOCK_TAGS:
            blocks.append(el)
        elif t == "div":
            has_child_block = any(_local_tag(c) in _CONTENT_BLOCK_TAGS or _local_tag(c) in ("div", "figure", "table") for c in el)
            if not has_child_block and " ".join(el.text_content().split()):
                blocks.append(el)
    return blocks


def _resolve_epub_href(base_dir: str, href: str) -> str:
    raw_clean = (href or "").split("#", 1)[0].split("?", 1)[0]
    clean = unquote(raw_clean)
    joined = posixpath.normpath(posixpath.join(base_dir, clean)) if base_dir else posixpath.normpath(clean)
    return joined.lstrip("/")


def parse_epub(path: Path) -> dict[str, Any]:
    st = path.stat()
    key = (str(path), st.st_mtime, st.st_size)
    with _epub_cache_lock:
        cached = _epub_cache.get(key)
        if cached is not None:
            return cached

    meta: dict[str, Any] = {
        "title": path.stem,
        "author": "",
        "description": "",
        "publisher": "",
        "isbn": "",
        "lang": "",
        "publish_date": "",
        "tags": [],
        "cover_member": "",
        "chapters": [],
        "estimated_pages": 1,
    }
    with zipfile.ZipFile(path, "r") as zf:
        names = set(zf.namelist())
        opf_path = ""
        if "META-INF/container.xml" in names:
            try:
                croot = etree.fromstring(zf.read("META-INF/container.xml"))
                rf = croot.xpath(".//*[local-name()='rootfile']/@full-path")
                if rf:
                    opf_path = str(rf[0])
            except Exception:
                pass
        if not opf_path:
            for n in names:
                if n.lower().endswith(".opf"):
                    opf_path = n
                    break
        if not opf_path or opf_path not in names:
            return meta

        opf_dir = posixpath.dirname(opf_path)
        opf_root = etree.fromstring(zf.read(opf_path))

        def all_dc(name: str) -> list[str]:
            return [str(v).strip() for v in opf_root.xpath(f".//*[local-name()='{name}']/text()") if str(v).strip()]

        def first_dc(name: str) -> str:
            vals = all_dc(name)
            return vals[0] if vals else ""

        if first_dc("title"):
            meta["title"] = first_dc("title")
        if first_dc("creator"):
            meta["author"] = first_dc("creator")
        if first_dc("description"):
            desc = re.sub(r"<[^>]+>", " ", first_dc("description"))
            meta["description"] = re.sub(r"\s+", " ", desc).strip()[:1600]
        if first_dc("publisher"):
            meta["publisher"] = first_dc("publisher")[:120]
        if first_dc("language"):
            meta["lang"] = normalize_lang_code(first_dc("language"))
        if first_dc("date"):
            meta["publish_date"] = _parse_date_str(first_dc("date"))
        for ident in all_dc("identifier"):
            isbn = _extract_isbn(ident)
            if isbn:
                meta["isbn"] = isbn
                break
        subjects = all_dc("subject")
        if subjects:
            meta["tags"] = list(dict.fromkeys(subjects))[:12]

        manifest: dict[str, dict[str, str]] = {}
        ncx_member = ""
        nav_member = ""
        cover_id = ""

        for m in opf_root.xpath(".//*[local-name()='meta']"):
            if (m.get("name") or "").lower() == "cover" and m.get("content"):
                cover_id = str(m.get("content")).strip()
                break

        for item in opf_root.xpath(".//*[local-name()='manifest']/*[local-name()='item']"):
            iid = str(item.get("id") or "")
            href = str(item.get("href") or "")
            mtype = str(item.get("media-type") or "")
            props = str(item.get("properties") or "")
            full = _resolve_epub_href(opf_dir, href)
            manifest[iid] = {"href": full, "media_type": mtype, "properties": props}
            if "cover-image" in props.split():
                meta["cover_member"] = full
            if "nav" in props.split():
                nav_member = full
            if mtype == "application/x-dtbncx+xml":
                ncx_member = full

        if not meta["cover_member"] and cover_id and cover_id in manifest:
            meta["cover_member"] = manifest[cover_id]["href"]
        if not meta["cover_member"]:
            for iid, info in manifest.items():
                if info["media_type"].startswith("image/") and "cover" in (iid + info["href"]).lower():
                    meta["cover_member"] = info["href"]
                    break
        if not meta["cover_member"]:
            for info in manifest.values():
                if info["media_type"].startswith("image/"):
                    meta["cover_member"] = info["href"]
                    break

        label_map: dict[str, str] = {}
        if ncx_member and ncx_member in names:
            try:
                ncx_dir = posixpath.dirname(ncx_member)
                ncx_root = etree.fromstring(zf.read(ncx_member))
                for np in ncx_root.xpath(".//*[local-name()='navPoint']"):
                    lbl = "".join(np.xpath("./*[local-name()='navLabel']/*[local-name()='text']/text()")).strip()
                    src = "".join(np.xpath("./*[local-name()='content']/@src")).strip()
                    if lbl and src:
                        resolved = _resolve_epub_href(ncx_dir, src)
                        label_map.setdefault(resolved, lbl)
            except Exception:
                pass
        if nav_member and nav_member in names:
            try:
                nav_dir = posixpath.dirname(nav_member)
                nav_doc = lxml_html.fromstring(zf.read(nav_member))
                for a in nav_doc.xpath(".//a[@href]"):
                    lbl = " ".join(a.text_content().split()).strip()
                    href = str(a.get("href") or "")
                    if lbl and href:
                        resolved = _resolve_epub_href(nav_dir, href)
                        label_map.setdefault(resolved, lbl)
            except Exception:
                pass

        chapters: list[dict[str, str]] = []
        total_html_bytes = 0
        spine_refs = opf_root.xpath(".//*[local-name()='spine']/*[local-name()='itemref']/@idref")
        for idx, idref in enumerate(spine_refs):
            info = manifest.get(str(idref))
            if not info:
                continue
            member = info["href"]
            if member not in names:
                continue
            try:
                zi = zf.getinfo(member)
                total_html_bytes += max(0, int(zi.file_size))
            except KeyError:
                pass
            title = label_map.get(member) or ""
            if not title:
                try:
                    raw_m = zf.read(member)
                    try:
                        doc = lxml_html.fromstring(raw_m)
                    except Exception:
                        cleaned_s = re.sub(r"^\s*<\?xml[^>]*\?>", "", raw_m.decode("utf-8", errors="replace"))
                        doc = lxml_html.fromstring(cleaned_s)
                    h = doc.xpath(".//h1|.//h2|.//title")
                    if h:
                        title = " ".join(h[0].text_content().split()).strip()[:80]
                except Exception:
                    pass
            if not title:
                title = f"章节 {idx + 1}"
            chapters.append({"title": title, "member": member})

        meta["chapters"] = chapters
        # Estimate realistic virtual page count from uncompressed XHTML byte length (~1800 bytes per page)
        meta["estimated_pages"] = max(len(chapters), (total_html_bytes + 1799) // 1800, 1)

    with _epub_cache_lock:
        if len(_epub_cache) > 128:
            _epub_cache.clear()
        _epub_cache[key] = meta
    return meta


def read_epub_cover(path: Path) -> bytes | None:
    info = parse_epub(path)
    member = info.get("cover_member") or ""
    if not member:
        return None
    try:
        with zipfile.ZipFile(path, "r") as zf:
            if member in zf.namelist():
                return zf.read(member)
    except Exception:
        pass
    return None


def read_epub_asset(path: Path, rel_member: str) -> tuple[bytes, str]:
    clean = posixpath.normpath(rel_member).lstrip("/")
    if clean.startswith("..") or "/../" in f"/{clean}/":
        raise PermissionError("非法资源路径")
    with zipfile.ZipFile(path, "r") as zf:
        names = zf.namelist()
        target = clean if clean in names else None
        if target is None:
            low = clean.lower()
            for n in names:
                if n.lower() == low:
                    target = n
                    break
        if target is None:
            raise FileNotFoundError("资源不存在")
        mime = mimetypes.guess_type(target)[0] or "application/octet-stream"
        return zf.read(target), mime


def _is_unsafe_uri(val: str) -> bool:
    v = re.sub(r"[\s\x00-\x1f]+", "", (val or "")).lower()
    if v.startswith(("javascript:", "vbscript:", "file:")):
        return True
    if v.startswith("data:") and not v.startswith(("data:image/png", "data:image/jpeg", "data:image/webp", "data:image/gif")):
        return True
    return False


def _parse_epub_xhtml(raw: bytes) -> Any:
    text = raw.decode("utf-8", errors="replace")
    cleaned = re.sub(r"^\s*<\?xml[^>]*\?>", "", text)
    return lxml_html.fromstring(cleaned)


def render_epub_chapter(path: Path, book_id: int, chapter_index: int, volume_chapter_id: int = 0) -> dict[str, Any]:
    info = parse_epub(path)
    chapters = info.get("chapters") or []
    if chapter_index < 0 or chapter_index >= len(chapters):
        raise IndexError("章节越界")
    ch = chapters[chapter_index]
    member = ch["member"]
    ch_dir = posixpath.dirname(member)
    qs_suffix = f"?chapter_id={volume_chapter_id}" if volume_chapter_id > 0 else ""

    with zipfile.ZipFile(path, "r") as zf:
        raw = zf.read(member)

    doc = _parse_epub_xhtml(raw)

    # Strict allowlist-oriented sanitization
    for bad in doc.xpath(_UNSAFE_TAGS_XPATH):
        parent = bad.getparent()
        if parent is not None:
            parent.remove(bad)

    for el in doc.iter():
        for attr in list(el.attrib.keys()):
            low = attr.lower()
            if low.startswith("on") or low in ("style", "srcdoc", "formaction"):
                del el.attrib[attr]
            elif (low in ("href", "src", "action") or low.endswith("href")) and _is_unsafe_uri(el.attrib[attr]):
                del el.attrib[attr]

    member_to_idx: dict[str, int] = {}
    for i, c in enumerate(chapters):
        m_path = c.get("member") or ""
        if m_path:
            member_to_idx[m_path] = i
            member_to_idx[unquote(m_path)] = i

    # Unwrap single-image SVG wrappers (common in EPUB illustrations) into clean crisp <img>
    for svg in list(doc.xpath(".//*[local-name()='svg']")):
        simgs = svg.xpath(".//*[local-name()='image']")
        if len(simgs) == 1:
            img_src = ""
            for attr, val in list(simgs[0].attrib.items()):
                if attr.lower().endswith("href") and str(val).strip():
                    img_src = str(val).strip()
                    break
            if img_src and not _is_unsafe_uri(img_src):
                if not img_src.startswith(("http://", "https://", "data:")):
                    resolved = _resolve_epub_href(ch_dir, unquote(img_src))
                    img_src = f"/api/reader/epub-asset/{book_id}/{quote(resolved, safe='/')}{qs_suffix}"
                fig = etree.Element("figure")
                fig.set("class", "ef-ebook-figure")
                new_img = etree.SubElement(fig, "img")
                new_img.set("src", img_src)
                new_img.set("decoding", "async")
                parent = svg.getparent()
                if parent is not None:
                    parent.replace(svg, fig)
                    continue
        for simg in simgs:
            for attr in list(simg.attrib.keys()):
                if attr.lower().endswith("href"):
                    src = str(simg.attrib[attr]).strip()
                    if src and not src.startswith(("http://", "https://", "data:", "/api/reader/epub-asset/")):
                        resolved = _resolve_epub_href(ch_dir, unquote(src))
                        simg.attrib[attr] = f"/api/reader/epub-asset/{book_id}/{quote(resolved, safe='/')}{qs_suffix}"

    for img in doc.xpath(".//img[@src]"):
        src = str(img.get("src") or "").strip()
        for dim_attr in ("width", "height"):
            if dim_attr in img.attrib:
                del img.attrib[dim_attr]
        if not src or src.startswith(("http://", "https://", "data:", "/api/reader/epub-asset/")):
            img.set("decoding", "async")
            continue
        resolved = _resolve_epub_href(ch_dir, unquote(src))
        img.set("src", f"/api/reader/epub-asset/{book_id}/{quote(resolved, safe='/')}{qs_suffix}")
        img.set("decoding", "async")

    # Resolve internal EPUB hyperlinks (TOC / cross-chapter / footnotes) & style external links
    for a in doc.xpath(".//a[@href]"):
        raw_href = str(a.get("href") or "").strip()
        if not raw_href:
            continue
        low_href = raw_href.lower()
        if low_href.startswith(("http://", "https://")):
            a.set("target", "_blank")
            a.set("rel", "noopener noreferrer")
            cur_cls = str(a.get("class") or "").strip()
            a.set("class", f"{cur_cls} ef-ebook-link".strip())
            continue
        if low_href.startswith(("mailto:", "tel:")):
            continue
        rel_part, _, frag = raw_href.partition("#")
        frag = unquote(frag).strip()
        target_idx: int | None = None
        if rel_part.strip():
            resolved = _resolve_epub_href(ch_dir, unquote(rel_part.strip()))
            target_idx = member_to_idx.get(resolved)
            if target_idx is None:
                target_idx = member_to_idx.get(unquote(resolved))
        elif frag:
            target_idx = chapter_index

        if target_idx is not None:
            a.set("href", "#epub-jump")
            a.set("data-epub-chapter", str(target_idx))
            if frag:
                a.set("data-epub-anchor", frag)
            cur_cls = str(a.get("class") or "").strip()
            a.set("class", f"{cur_cls} ef-ebook-link".strip())
        else:
            del a.attrib["href"]

    body = doc.find("body")
    target_root = body if body is not None else doc
    for pidx, blk in enumerate(_iter_content_blocks(target_root)):
        blk.set("data-pidx", str(pidx))

    inner_html = (
        "".join(etree.tostring(child, encoding="unicode", method="html") for child in body)
        if body is not None
        else etree.tostring(doc, encoding="unicode", method="html")
    )
    if not inner_html.strip():
        txt = " ".join(doc.text_content().split())
        inner_html = f"<p data-pidx='0'>{html.escape(txt)}</p>"
    return {
        "index": chapter_index,
        "total": len(chapters),
        "title": ch["title"],
        "html": f"<article class='ef-ebook-article'>{inner_html}</article>",
    }


def search_ebook_text(path: Path, fmt: str, query: str, max_hits: int = 60) -> list[dict[str, Any]]:
    q = (query or "").strip()
    if not q or len(q) < 1:
        return []
    q_low = q.lower()
    hits: list[dict[str, Any]] = []

    if fmt == "txt":
        chs = parse_txt_chapters(path)
        for idx, c in enumerate(chs):
            ch_hits = 0
            title_txt = (c.get("title") or "").strip()
            lines = [ln.strip() for ln in (c.get("content") or "").split("\n") if ln.strip()]
            blocks = [title_txt, *lines]
            for pidx, btxt in enumerate(blocks):
                if not btxt:
                    continue
                f = btxt.lower().find(q_low)
                if f < 0:
                    continue
                start = max(0, f - 28)
                end = min(len(btxt), f + len(q) + 48)
                snippet = re.sub(r"\s+", " ", btxt[start:end]).strip()
                hits.append(
                    {
                        "chapter_index": idx,
                        "chapter_title": c["title"],
                        "paragraph_index": pidx,
                        "snippet": snippet,
                    }
                )
                ch_hits += 1
                if len(hits) >= max_hits or ch_hits >= 6:
                    break
            if len(hits) >= max_hits:
                break
        return hits

    if fmt == "epub":
        info = parse_epub(path)
        chs = info.get("chapters") or []
        with zipfile.ZipFile(path, "r") as zf:
            for idx, c in enumerate(chs):
                if len(hits) >= max_hits:
                    break
                try:
                    raw = zf.read(c["member"])
                    doc = _parse_epub_xhtml(raw)
                    for bad in doc.xpath(_UNSAFE_TAGS_XPATH):
                        parent = bad.getparent()
                        if parent is not None:
                            parent.remove(bad)
                    target_root = doc.find("body")
                    if target_root is None:
                        target_root = doc
                except Exception:
                    continue
                ch_hits = 0
                for pidx, blk in enumerate(_iter_content_blocks(target_root)):
                    btxt = re.sub(r"\s+", " ", blk.text_content()).strip()
                    if not btxt:
                        continue
                    f = btxt.lower().find(q_low)
                    if f < 0:
                        continue
                    start = max(0, f - 28)
                    end = min(len(btxt), f + len(q) + 48)
                    hits.append(
                        {
                            "chapter_index": idx,
                            "chapter_title": c["title"],
                            "paragraph_index": pidx,
                            "snippet": btxt[start:end].strip(),
                        }
                    )
                    ch_hits += 1
                    if len(hits) >= max_hits or ch_hits >= 6:
                        break
        return hits
    return []


def extract_pdf_metadata(path: Path) -> dict[str, Any]:
    """Extract cleaned PDF Info metadata guarded by global PDFium lock (filters scanner noise)."""
    out: dict[str, Any] = {}
    try:
        import pypdfium2 as pdfium  # type: ignore

        with _pdfium_lock:
            pdf = pdfium.PdfDocument(str(path))
            try:
                raw_meta = pdf.get_metadata_dict() if hasattr(pdf, "get_metadata_dict") else {}
            finally:
                pdf.close()
        if not isinstance(raw_meta, dict):
            return out
        author = str(raw_meta.get("Author") or "").strip()
        creator = str(raw_meta.get("Creator") or "").strip()
        if (author and _PDF_GARBAGE_AUTHOR_RE.search(author)) or (creator and _PDF_GARBAGE_AUTHOR_RE.search(creator)):
            return out
        title = str(raw_meta.get("Title") or "").strip()
        if title and not _PDF_GARBAGE_TITLE_RE.search(title) and len(title) <= 120:
            out["title"] = title
        if author and len(author) <= 80:
            out["author"] = author
        subj = str(raw_meta.get("Subject") or "").strip()
        if subj and not _PDF_GARBAGE_TITLE_RE.search(subj) and subj.lower() != title.lower():
            if len(subj) >= 20:
                out["description"] = subj[:1200]
            else:
                out.setdefault("tags", []).append(subj)
        kw = str(raw_meta.get("Keywords") or "").strip()
        if kw and not _PDF_GARBAGE_TITLE_RE.search(kw):
            out.setdefault("tags", []).extend([t.strip() for t in re.split(r"[,，;；]", kw) if t.strip()][:8])
        pub_dt = _parse_date_str(str(raw_meta.get("CreationDate") or ""))
        if pub_dt:
            out["publish_date"] = pub_dt
    except Exception:
        pass
    return out


def pdf_page_count(path: Path) -> int:
    try:
        import pypdfium2 as pdfium  # type: ignore

        with _pdfium_lock:
            pdf = pdfium.PdfDocument(str(path))
            try:
                return max(1, len(pdf))
            finally:
                pdf.close()
    except ImportError:
        try:
            sz = path.stat().st_size
            with open(path, "rb") as f:
                head = f.read(min(65536, sz))
                tail = b""
                if sz > 65536:
                    f.seek(max(0, sz - 131072))
                    tail = f.read(131072)
            chunk = tail + head
            counts = [int(m) for m in re.findall(rb"/Type\s*/Pages\b[^>]{0,200}?/Count\s+(\d+)", chunk)]
            if not counts:
                counts = [int(m) for m in re.findall(rb"/Count\s+(\d+)", chunk)]
            return max(counts) if counts else 1
        except Exception:
            return 1
    except Exception:
        return 1


def render_pdf_page(path: Path, page_index: int, dpi: int = 150, webp: bool = False) -> tuple[bytes, str]:
    try:
        import pypdfium2 as pdfium  # type: ignore
    except ImportError as exc:
        raise RuntimeError("当前运行环境未安装 pypdfium2，请使用 Docker 镜像运行 PDF 渲染") from exc

    with _pdfium_lock:
        pdf = pdfium.PdfDocument(str(path))
        try:
            if page_index < 0 or page_index >= len(pdf):
                raise IndexError("PDF 页码越界")
            page = pdf[page_index]
            scale = max(0.75, min(3.0, dpi / 72.0))
            bitmap = page.render(scale=scale)
            pil_img: Image.Image = bitmap.to_pil()
        finally:
            pdf.close()

    if pil_img.mode != "RGB":
        pil_img = pil_img.convert("RGB")
    buf = io.BytesIO()
    if webp:
        pil_img.save(buf, format="WEBP", quality=85, method=1)
        return buf.getvalue(), "image/webp"
    pil_img.save(buf, format="PNG")
    return buf.getvalue(), "image/png"
