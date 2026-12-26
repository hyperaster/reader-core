import json
import re
from typing import Any
from urllib.parse import quote, urljoin

import yaml
from lxml import html as lxml_html

from ..core import http_client
from .base import SourceAdapter

YAML_SOURCE_SPEC = """# READER HUB 声明式书源规范 (YAML v1)
# 纯扩展规则格式，不含任何内置第三方站点。
id: my-source-id
name: 示例书源
version: "1.0.0"
lang: zh
nsfw: false
base_url: https://example.org
headers:
  Referer: https://example.org/

# 支持 html (XPath) 或 json (点号路径) 两种解析模式
popular:
  url: /popular?page={page}
  mode: html          # html | json
  items: //div[@class='manga-card']
  id: .//a/@href
  title: .//h3/text()
  cover: .//img/@src
  author: .//span[@class='author']/text()

latest:
  url: /latest?page={page}
  mode: html
  items: //div[@class='manga-card']
  id: .//a/@href
  title: .//h3/text()
  cover: .//img/@src

search:
  url: /search?q={query}&page={page}
  mode: html
  items: //div[@class='manga-card']
  id: .//a/@href
  title: .//h3/text()
  cover: .//img/@src

detail:
  url: "{id}"
  mode: html
  title: //h1/text()
  author: //span[@class='author']/text()
  description: //div[@class='desc']/text()
  cover: //img[@class='cover']/@src
  tags: //a[@class='tag']/text()

chapters:
  url: "{id}"
  mode: html
  items: //ul[@class='chapters']/li/a
  id: ./@href
  title: ./text()
  reverse: true

pages:
  url: "{chapter_id}"
  mode: html          # 也支持 regex: 'imgUrl":"([^"]+)"'
  items: //div[@class='reader']//img/@src
"""


def _json_path(obj: Any, path: str) -> Any:
    if not path:
        return None
    cur = obj
    for part in path.split("."):
        if cur is None:
            return None
        if isinstance(cur, dict):
            cur = cur.get(part)
        elif isinstance(cur, list) and part.isdigit():
            idx = int(part)
            cur = cur[idx] if 0 <= idx < len(cur) else None
        else:
            return None
    return cur


def _extract_html_val(node: Any, expr: str) -> str:
    if not expr:
        return ""
    try:
        res = node.xpath(expr)
    except Exception:
        return ""
    if isinstance(res, list):
        if not res:
            return ""
        first = res[0]
        if hasattr(first, "text_content"):
            return " ".join(first.text_content().split()).strip()
        return str(first).strip()
    return str(res).strip()


def _extract_html_list(node: Any, expr: str) -> list[str]:
    if not expr:
        return []
    try:
        res = node.xpath(expr)
    except Exception:
        return []
    out: list[str] = []
    if isinstance(res, list):
        for r in res:
            s = " ".join(r.text_content().split()).strip() if hasattr(r, "text_content") else str(r).strip()
            if s:
                out.append(s)
    return out


def validate_yaml_source(yaml_text: str) -> dict[str, Any]:
    try:
        cfg = yaml.safe_load(yaml_text)
    except Exception as exc:
        raise ValueError(f"YAML 语法错误: {exc}") from exc
    if not isinstance(cfg, dict):
        raise ValueError("YAML 根节点必须为映射对象")
    base_url = str(cfg.get("base_url") or "").strip()
    if base_url:
        http_client.validate_http_url(base_url)
    if not any(k in cfg for k in ("popular", "search", "latest")):
        raise ValueError("书源 YAML 至少需要定义 popular / latest / search 其中之一")
    return cfg


class YamlSourceAdapter(SourceAdapter):
    def __init__(self, row: dict[str, Any]):
        super().__init__(row)
        self.cfg = yaml.safe_load(row.get("yaml_content") or "{}") or {}
        if not isinstance(self.cfg, dict):
            self.cfg = {}
        if not self.base_url and self.cfg.get("base_url"):
            self.base_url = str(self.cfg["base_url"]).rstrip("/")

    def image_headers(self) -> dict[str, str]:
        hdrs = super().image_headers()
        extra = self.cfg.get("headers") or {}
        if isinstance(extra, dict):
            for k, v in extra.items():
                hdrs[str(k)] = str(v)
        return hdrs

    def _build_url(self, tpl: str, **params: Any) -> str:
        raw = tpl
        for k, v in params.items():
            raw = raw.replace("{" + k + "}", str(v))
        if raw.startswith(("http://", "https://")):
            return raw
        return urljoin(self.base_url + "/", raw.lstrip("/"))

    def _request(self, url: str) -> bytes:
        http_client.validate_http_url(url)
        st, _, raw, _ = http_client.fetch(
            url,
            headers=self.image_headers(),
            timeout=18.0,
            use_proxy=self.use_proxy,
        )
        if st >= 400:
            raise RuntimeError(f"远端返回 HTTP {st}")
        return raw

    def _parse_list_section(self, sec: dict[str, Any], **params: Any) -> list[dict[str, Any]]:
        if not sec or not sec.get("url"):
            return []
        url = self._build_url(str(sec["url"]), **params)
        raw = self._request(url)
        mode = str(sec.get("mode") or "html").lower()
        out: list[dict[str, Any]] = []

        if mode == "json":
            data = json.loads(raw.decode("utf-8", errors="replace"))
            items = _json_path(data, str(sec.get("items") or "")) if sec.get("items") else data
            if not isinstance(items, list):
                return []
            for it in items:
                if not isinstance(it, dict):
                    continue
                rid = str(_json_path(it, str(sec.get("id") or "id")) or "").strip()
                title = str(_json_path(it, str(sec.get("title") or "title")) or "").strip()
                if not rid or not title:
                    continue
                cover = str(_json_path(it, str(sec.get("cover") or "cover")) or "").strip()
                if cover and not cover.startswith(("http://", "https://")):
                    cover = urljoin(self.base_url + "/", cover)
                out.append(
                    {
                        "source_id": self.id,
                        "source_name": self.name,
                        "remote_id": rid,
                        "title": title,
                        "cover_url": cover,
                        "author": str(_json_path(it, str(sec.get("author") or "author")) or "").strip(),
                    }
                )
            return out

        doc = lxml_html.fromstring(raw.decode("utf-8", errors="replace"))
        nodes = doc.xpath(str(sec.get("items") or "")) if sec.get("items") else []
        for node in nodes:
            rid = _extract_html_val(node, str(sec.get("id") or ".//a/@href"))
            title = _extract_html_val(node, str(sec.get("title") or ".//a/text()"))
            if not rid or not title:
                continue
            cover = _extract_html_val(node, str(sec.get("cover") or ".//img/@src"))
            if cover and not cover.startswith(("http://", "https://")):
                cover = urljoin(url, cover)
            out.append(
                {
                    "source_id": self.id,
                    "source_name": self.name,
                    "remote_id": rid,
                    "title": title,
                    "cover_url": cover,
                    "author": _extract_html_val(node, str(sec.get("author") or "")),
                }
            )
        return out

    def popular(self, page: int = 1, **_kwargs: Any) -> list[dict[str, Any]]:
        sec = self.cfg.get("popular") or self.cfg.get("latest") or {}
        return self._parse_list_section(sec, page=page)

    def latest(self, page: int = 1, **_kwargs: Any) -> list[dict[str, Any]]:
        sec = self.cfg.get("latest") or self.cfg.get("popular") or {}
        return self._parse_list_section(sec, page=page)

    def search(self, query: str, page: int = 1, **_kwargs: Any) -> list[dict[str, Any]]:
        sec = self.cfg.get("search") or {}
        return self._parse_list_section(sec, query=quote(query), page=page)

    def detail(self, remote_id: str) -> dict[str, Any]:
        sec = self.cfg.get("detail") or {}
        if not sec or not sec.get("url"):
            return {"source_id": self.id, "remote_id": remote_id, "title": remote_id, "author": "", "description": "", "cover_url": "", "tags": []}
        url = self._build_url(str(sec["url"]), id=remote_id)
        raw = self._request(url)
        mode = str(sec.get("mode") or "html").lower()
        if mode == "json":
            data = json.loads(raw.decode("utf-8", errors="replace"))
            cover = str(_json_path(data, str(sec.get("cover") or "cover")) or "")
            if cover and not cover.startswith(("http://", "https://")):
                cover = urljoin(self.base_url + "/", cover)
            tags = _json_path(data, str(sec.get("tags") or "tags")) or []
            return {
                "source_id": self.id,
                "source_name": self.name,
                "remote_id": remote_id,
                "title": str(_json_path(data, str(sec.get("title") or "title")) or remote_id),
                "author": str(_json_path(data, str(sec.get("author") or "author")) or ""),
                "description": str(_json_path(data, str(sec.get("description") or "description")) or ""),
                "cover_url": cover,
                "tags": [str(t) for t in tags] if isinstance(tags, list) else [],
            }
        doc = lxml_html.fromstring(raw.decode("utf-8", errors="replace"))
        cover = _extract_html_val(doc, str(sec.get("cover") or ""))
        if cover and not cover.startswith(("http://", "https://")):
            cover = urljoin(url, cover)
        return {
            "source_id": self.id,
            "source_name": self.name,
            "remote_id": remote_id,
            "title": _extract_html_val(doc, str(sec.get("title") or "")) or remote_id,
            "author": _extract_html_val(doc, str(sec.get("author") or "")),
            "description": _extract_html_val(doc, str(sec.get("description") or "")),
            "cover_url": cover,
            "tags": _extract_html_list(doc, str(sec.get("tags") or "")),
        }

    def chapters(self, remote_id: str) -> list[dict[str, Any]]:
        sec = self.cfg.get("chapters") or {}
        if not sec or not sec.get("url"):
            return []
        url = self._build_url(str(sec["url"]), id=remote_id)
        raw = self._request(url)
        mode = str(sec.get("mode") or "html").lower()
        out: list[dict[str, Any]] = []
        if mode == "json":
            data = json.loads(raw.decode("utf-8", errors="replace"))
            items = _json_path(data, str(sec.get("items") or "")) if sec.get("items") else data
            if isinstance(items, list):
                for it in items:
                    if not isinstance(it, dict):
                        continue
                    cid = str(_json_path(it, str(sec.get("id") or "id")) or "").strip()
                    title = str(_json_path(it, str(sec.get("title") or "title")) or cid).strip()
                    if cid:
                        out.append({"remote_chapter_id": cid, "title": title})
        else:
            doc = lxml_html.fromstring(raw.decode("utf-8", errors="replace"))
            nodes = doc.xpath(str(sec.get("items") or "")) if sec.get("items") else []
            for node in nodes:
                cid = _extract_html_val(node, str(sec.get("id") or "./@href"))
                title = _extract_html_val(node, str(sec.get("title") or "./text()")) or cid
                if cid:
                    out.append({"remote_chapter_id": cid, "title": title})
        if sec.get("reverse"):
            out.reverse()
        return out

    def pages(self, remote_chapter_id: str) -> list[str]:
        sec = self.cfg.get("pages") or {}
        if not sec or not sec.get("url"):
            return []
        url = self._build_url(str(sec["url"]), chapter_id=remote_chapter_id)
        raw = self._request(url)
        mode = str(sec.get("mode") or "html").lower()
        imgs: list[str] = []
        if mode == "regex":
            pattern = str(sec.get("regex") or "")
            if pattern:
                imgs = re.findall(pattern, raw.decode("utf-8", errors="replace"))
        elif mode == "json":
            data = json.loads(raw.decode("utf-8", errors="replace"))
            items = _json_path(data, str(sec.get("items") or "")) if sec.get("items") else data
            if isinstance(items, list):
                key = str(sec.get("url_key") or "")
                for it in items:
                    u = _json_path(it, key) if (key and isinstance(it, dict)) else it
                    if isinstance(u, str) and u.strip():
                        imgs.append(u.strip())
        else:
            doc = lxml_html.fromstring(raw.decode("utf-8", errors="replace"))
            imgs = _extract_html_list(doc, str(sec.get("items") or "//img/@src"))
        return [urljoin(url, u) if not u.startswith(("http://", "https://")) else u for u in imgs]
