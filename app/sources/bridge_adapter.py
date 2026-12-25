import base64
import json
from typing import Any
from urllib.parse import quote, urljoin

from lxml import etree

from ..core import http_client
from .base import SourceAdapter


class SuwayomiBridgeAdapter(SourceAdapter):
    """Bridge to an existing self-hosted Suwayomi / Tachidesk server."""

    def __init__(self, row: dict[str, Any]):
        super().__init__(row)
        cfg = json.loads(row.get("config_json") or "{}")
        self.suwayomi_source_id = str(cfg.get("suwayomi_source_id") or "").strip()
        self.username = str(cfg.get("username") or "").strip()
        self.password = str(cfg.get("password") or "").strip()

    def _headers(self) -> dict[str, str]:
        h = {"Accept": "application/json"}
        if self.username and self.password:
            tok = base64.b64encode(f"{self.username}:{self.password}".encode("utf-8")).decode("ascii")
            h["Authorization"] = f"Basic {tok}"
        return h

    def image_headers(self) -> dict[str, str]:
        return self._headers()

    def _get(self, path: str) -> Any:
        url = f"{self.base_url}{path}"
        http_client.validate_http_url(url)
        st, data, _ = http_client.fetch_json(url, headers=self._headers(), timeout=20.0, use_proxy=self.use_proxy)
        if st >= 400:
            raise RuntimeError(f"Suwayomi 返回 HTTP {st}")
        return data

    def _resolve_source_id(self) -> str:
        if self.suwayomi_source_id:
            return self.suwayomi_source_id
        lst = self._get("/api/v1/source/list")
        if isinstance(lst, list) and lst:
            return str(lst[0].get("id") or "")
        raise RuntimeError("Suwayomi 未发现可用书源，请在配置中指定 suwayomi_source_id")

    def _map_manga(self, m: dict[str, Any]) -> dict[str, Any]:
        thumb = str(m.get("thumbnailUrl") or "")
        if thumb and not thumb.startswith(("http://", "https://")):
            thumb = urljoin(self.base_url + "/", thumb.lstrip("/"))
        return {
            "source_id": self.id,
            "source_name": self.name,
            "remote_id": str(m.get("id") or ""),
            "title": str(m.get("title") or ""),
            "author": str(m.get("author") or ""),
            "description": str(m.get("description") or ""),
            "cover_url": thumb,
            "tags": list(m.get("genre") or []),
        }

    def popular(self, page: int = 1) -> list[dict[str, Any]]:
        sid = self._resolve_source_id()
        data = self._get(f"/api/v1/source/{sid}/popular/{page}")
        items = data.get("mangaList") if isinstance(data, dict) else []
        return [self._map_manga(m) for m in (items or [])]

    def latest(self, page: int = 1) -> list[dict[str, Any]]:
        sid = self._resolve_source_id()
        data = self._get(f"/api/v1/source/{sid}/latest/{page}")
        items = data.get("mangaList") if isinstance(data, dict) else []
        return [self._map_manga(m) for m in (items or [])]

    def search(self, query: str, page: int = 1) -> list[dict[str, Any]]:
        sid = self._resolve_source_id()
        data = self._get(f"/api/v1/source/{sid}/search?searchTerm={quote(query)}&pageNum={page}")
        items = data.get("mangaList") if isinstance(data, dict) else []
        return [self._map_manga(m) for m in (items or [])]

    def detail(self, remote_id: str) -> dict[str, Any]:
        data = self._get(f"/api/v1/manga/{remote_id}/?onlineFetch=true")
        return self._map_manga(data if isinstance(data, dict) else {})

    def chapters(self, remote_id: str) -> list[dict[str, Any]]:
        data = self._get(f"/api/v1/manga/{remote_id}/chapters?onlineFetch=true")
        out: list[dict[str, Any]] = []
        if isinstance(data, list):
            for ch in data:
                idx = ch.get("index")
                out.append(
                    {
                        "remote_chapter_id": f"{remote_id}:{idx}",
                        "title": str(ch.get("name") or f"第 {idx} 话"),
                        "page_count": int(ch.get("pageCount") or 0),
                    }
                )
        return out

    def pages(self, remote_chapter_id: str) -> list[str]:
        mid, _, idx = remote_chapter_id.partition(":")
        ch = self._get(f"/api/v1/manga/{mid}/chapter/{idx}")
        cnt = int(ch.get("pageCount") or 0) if isinstance(ch, dict) else 0
        return [f"{self.base_url}/api/v1/manga/{mid}/chapter/{idx}/page/{i}" for i in range(cnt)]


class OpdsBridgeAdapter(SourceAdapter):
    """Bridge to standard OPDS 1.2 Atom XML catalogs (Komga / Kavita / Calibre)."""

    def __init__(self, row: dict[str, Any]):
        super().__init__(row)
        cfg = json.loads(row.get("config_json") or "{}")
        self.username = str(cfg.get("username") or "").strip()
        self.password = str(cfg.get("password") or "").strip()

    def _headers(self) -> dict[str, str]:
        h = {"Accept": "application/atom+xml, application/xml, text/xml"}
        if self.username and self.password:
            tok = base64.b64encode(f"{self.username}:{self.password}".encode("utf-8")).decode("ascii")
            h["Authorization"] = f"Basic {tok}"
        return h

    def image_headers(self) -> dict[str, str]:
        return self._headers()

    def _fetch_feed(self, url: str) -> list[dict[str, Any]]:
        http_client.validate_http_url(url)
        st, _, raw, _ = http_client.fetch(url, headers=self._headers(), timeout=20.0, use_proxy=self.use_proxy)
        if st >= 400:
            raise RuntimeError(f"OPDS 源返回 HTTP {st}")
        root = etree.fromstring(raw)
        out: list[dict[str, Any]] = []
        for entry in root.xpath(".//*[local-name()='entry']"):
            title = "".join(entry.xpath("./*[local-name()='title']/text()")).strip()
            eid = "".join(entry.xpath("./*[local-name()='id']/text()")).strip() or title
            author = "".join(entry.xpath("./*[local-name()='author']/*[local-name()='name']/text()")).strip()
            summary = "".join(entry.xpath("./*[local-name()='summary' or local-name()='content']/text()")).strip()
            cover = ""
            href = ""
            for ln in entry.xpath("./*[local-name()='link']"):
                rel = str(ln.get("rel") or "")
                lhref = str(ln.get("href") or "")
                if not lhref:
                    continue
                abs_href = urljoin(url, lhref)
                if "image" in rel or "thumbnail" in rel:
                    if not cover:
                        cover = abs_href
                elif "subsection" in rel or "acquisition" in rel or not href:
                    href = abs_href
            if title:
                out.append(
                    {
                        "source_id": self.id,
                        "source_name": self.name,
                        "remote_id": href or eid,
                        "title": title,
                        "author": author,
                        "description": summary[:500],
                        "cover_url": cover,
                        "tags": ["OPDS"],
                    }
                )
        return out

    def popular(self, page: int = 1) -> list[dict[str, Any]]:
        return self._fetch_feed(self.base_url)

    def search(self, query: str, page: int = 1) -> list[dict[str, Any]]:
        q = query.strip().lower()
        items = self._fetch_feed(self.base_url)
        if not q:
            return items
        return [it for it in items if q in it["title"].lower() or q in it.get("author", "").lower()]

    def detail(self, remote_id: str) -> dict[str, Any]:
        return {
            "source_id": self.id,
            "source_name": self.name,
            "remote_id": remote_id,
            "title": remote_id.rsplit("/", 1)[-1] or "OPDS 条目",
            "author": "",
            "description": "来自 OPDS 远程目录",
            "cover_url": "",
            "tags": ["OPDS"],
        }

    def chapters(self, remote_id: str) -> list[dict[str, Any]]:
        if remote_id.startswith(("http://", "https://")):
            try:
                entries = self._fetch_feed(remote_id)
                return [{"remote_chapter_id": e["remote_id"], "title": e["title"]} for e in entries]
            except Exception:
                return [{"remote_chapter_id": remote_id, "title": "默认条目"}]
        return []

    def pages(self, remote_chapter_id: str) -> list[str]:
        return [remote_chapter_id] if remote_chapter_id.startswith(("http://", "https://")) else []
