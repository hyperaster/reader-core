import html
import io
import mimetypes
import os
import posixpath
import re
import threading
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import quote

from lxml import etree, html as lxml_html
from PIL import Image

_CHAPTER_HEADING_RE = re.compile(
    r"^\s*(?:第[零一二三四五六七八九十百千万两0-9]{1,8}[章节回卷部集篇讲][^\n]{0,40}|"
    r"Chapter\s+\d+[^\n]{0,40}|CHAPTER\s+\d+[^\n]{0,40}|"
    r"序章[^\n]{0,30}|楔子[^\n]{0,30}|尾声[^\n]{0,30}|番外[^\n]{0,30})\s*$",
    re.M,
)

_epub_cache_lock = threading.Lock()
_epub_cache: dict[tuple[str, float, int], dict[str, Any]] = {}
_txt_cache_lock = threading.Lock()
_txt_cache: dict[tuple[str, float, int], list[dict[str, str]]] = {}


def _detect_txt_encoding(raw: bytes) -> str:
    if raw.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    for enc in ("utf-8", "gb18030", "big5", "shift_jis", "latin-1"):
        try:
            raw[:65536].decode(enc)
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
        # Chunk into ~8000-char chapters on paragraph boundaries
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


def render_txt_chapter_html(chapter: dict[str, str]) -> str:
    title = html.escape(chapter.get("title") or "")
    lines = [ln.strip() for ln in (chapter.get("content") or "").split("\n") if ln.strip()]
    paras = "".join(f"<p>{html.escape(ln)}</p>" for ln in lines)
    return f"<article class='ef-ebook-article'><h1>{title}</h1>{paras}</article>"


def _resolve_epub_href(base_dir: str, href: str) -> str:
    clean = (href or "").split("#", 1)[0].split("?", 1)[0]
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
        "tags": [],
        "cover_member": "",
        "chapters": [],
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

        def first_dc(name: str) -> str:
            vals = opf_root.xpath(f".//*[local-name()='{name}']/text()")
            return str(vals[0]).strip() if vals else ""

        if first_dc("title"):
            meta["title"] = first_dc("title")
        if first_dc("creator"):
            meta["author"] = first_dc("creator")
        if first_dc("description"):
            meta["description"] = re.sub(r"<[^>]+>", "", first_dc("description")).strip()[:1200]
        subjects = [str(s).strip() for s in opf_root.xpath(".//*[local-name()='subject']/text()") if str(s).strip()]
        if subjects:
            meta["tags"] = list(dict.fromkeys(subjects))[:12]

        manifest: dict[str, dict[str, str]] = {}
        ncx_member = ""
        nav_member = ""
        cover_id = ""

        # Check OPF2 <meta name="cover" content="id"/>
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

        # Build TOC label map (href -> title)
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
        spine_refs = opf_root.xpath(".//*[local-name()='spine']/*[local-name()='itemref']/@idref")
        for idx, idref in enumerate(spine_refs):
            info = manifest.get(str(idref))
            if not info:
                continue
            member = info["href"]
            if member not in names:
                continue
            title = label_map.get(member) or ""
            if not title:
                try:
                    doc = lxml_html.fromstring(zf.read(member))
                    h = doc.xpath(".//h1|.//h2|.//title")
                    if h:
                        title = " ".join(h[0].text_content().split()).strip()[:80]
                except Exception:
                    pass
            if not title:
                title = f"章节 {idx + 1}"
            chapters.append({"title": title, "member": member})

        meta["chapters"] = chapters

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
        if clean not in zf.namelist():
            raise FileNotFoundError("资源不存在")
        mime = mimetypes.guess_type(clean)[0] or "application/octet-stream"
        return zf.read(clean), mime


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

    try:
        doc = lxml_html.fromstring(raw)
    except Exception:
        cleaned_str = re.sub(r"^\s*<\?xml[^>]*\?>", "", raw.decode("utf-8", errors="replace"))
        doc = lxml_html.fromstring(cleaned_str)
    # Remove unsafe tags
    for bad in doc.xpath(".//script|.//iframe|.//object|.//embed|.//form|.//style|.//link"):
        parent = bad.getparent()
        if parent is not None:
            parent.remove(bad)
    # Remove inline event handlers and javascript: links
    for el in doc.iter():
        for attr in list(el.attrib.keys()):
            low = attr.lower()
            if low.startswith("on") or low == "style":
                del el.attrib[attr]
            elif low in ("href", "src") and el.attrib[attr].strip().lower().startswith("javascript:"):
                del el.attrib[attr]
    # Rewrite relative image paths to authenticated EPUB asset endpoint
    for img in doc.xpath(".//img[@src]"):
        src = str(img.get("src") or "").strip()
        if not src or src.startswith(("http://", "https://", "data:")):
            continue
        resolved = _resolve_epub_href(ch_dir, src)
        img.set("src", f"/api/reader/epub-asset/{book_id}/{quote(resolved, safe='/')}{qs_suffix}")
        img.set("loading", "lazy")

    # Handle SVG <image xlink:href="...">
    for simg in doc.xpath(".//*[local-name()='image']"):
        for attr in list(simg.attrib.keys()):
            if attr.endswith("href"):
                src = str(simg.attrib[attr]).strip()
                if src and not src.startswith(("http://", "https://", "data:")):
                    resolved = _resolve_epub_href(ch_dir, src)
                    simg.attrib[attr] = f"/api/reader/epub-asset/{book_id}/{quote(resolved, safe='/')}{qs_suffix}"

    body = doc.find("body")
    inner_html = (
        "".join(etree.tostring(child, encoding="unicode", method="html") for child in body)
        if body is not None
        else etree.tostring(doc, encoding="unicode", method="html")
    )
    if not inner_html.strip():
        txt = " ".join(doc.text_content().split())
        inner_html = f"<p>{html.escape(txt)}</p>"
    return {
        "index": chapter_index,
        "total": len(chapters),
        "title": ch["title"],
        "html": f"<article class='ef-ebook-article'>{inner_html}</article>",
    }


def pdf_page_count(path: Path) -> int:
    try:
        import pypdfium2 as pdfium  # type: ignore

        pdf = pdfium.PdfDocument(str(path))
        try:
            return len(pdf)
        finally:
            pdf.close()
    except ImportError:
        # Fast O(1) tail/head inspection for /Pages /Count without reading multi-100MB PDFs into RAM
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

    pdf = pdfium.PdfDocument(str(path))
    try:
        if page_index < 0 or page_index >= len(pdf):
            raise IndexError("PDF 页码越界")
        page = pdf[page_index]
        scale = max(0.75, min(3.0, dpi / 72.0))
        bitmap = page.render(scale=scale)
        pil_img: Image.Image = bitmap.to_pil()
        if pil_img.mode != "RGB":
            pil_img = pil_img.convert("RGB")
        buf = io.BytesIO()
        if webp:
            pil_img.save(buf, format="WEBP", quality=85, method=1)
            return buf.getvalue(), "image/webp"
        pil_img.save(buf, format="PNG")
        return buf.getvalue(), "image/png"
    finally:
        pdf.close()
