from __future__ import annotations

import base64
import sqlite3
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlencode

from .. import auth, db

_ATOM_NS = "http://www.w3.org/2005/Atom"
_OPDS_NS = "http://opds-spec.org/2010/catalog"
_OPDS_NAV_TYPE = "application/atom+xml;profile=opds-catalog;kind=navigation"
_OPDS_TYPE = "application/atom+xml;profile=opds-catalog;kind=acquisition"
_AUTH_HEADER = 'Basic realm="READER HUB OPDS"'
_PAGE_SIZE = 50
_MIME = {"epub": "application/epub+zip", "pdf": "application/pdf",
         "cbz": "application/vnd.comicbook+zip", "cbr": "application/vnd.comicbook-rar",
         "cb7": "application/x-cb7", "txt": "text/plain; charset=utf-8"}
ET.register_namespace("", _ATOM_NS)
ET.register_namespace("opds", _OPDS_NS)


def _tag(name: str) -> str:
    return f"{{{_ATOM_NS}}}{name}"


def _q(qs: dict[str, list[str]], key: str, default: str = "") -> str:
    vals = qs.get(key)
    return vals[0] if vals else default


def _iso(ts: Any) -> str:
    try:
        return datetime.fromtimestamp(int(ts), timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (TypeError, ValueError, OverflowError, OSError):
        return "1970-01-01T00:00:00Z"


def _user_from_headers(req_headers: dict[str, str]) -> dict[str, Any] | None:
    cookie = req_headers.get("cookie", "")
    tok = auth.parse_cookie_token(cookie)
    authz = req_headers.get("authorization", "")
    if not tok and authz.lower().startswith("bearer "):
        tok = authz[7:].strip()
    user = auth.verify_token(tok)
    if user or not authz.lower().startswith("basic "):
        return user
    try:
        decoded = base64.b64decode(authz[6:].strip(), validate=True).decode("utf-8")
        username, sep, password = decoded.partition(":")
        if not sep:
            return None
        authenticator = getattr(auth, "authenticate", None)
        if callable(authenticator):
            return authenticator(username, password)
        row = auth.get_user_by_username(username)
        if not row or not auth.verify_password(password, row["password_hash"]):
            return None
        return auth.get_user_by_id(int(row["id"]))
    except Exception:
        return None


def _feed(title: str, feed_id: str, updated: str) -> ET.Element:
    root = ET.Element(_tag("feed"))
    root.set("xmlns:opds", _OPDS_NS)
    for name, text in (("id", feed_id), ("title", title), ("updated", updated)):
        ET.SubElement(root, _tag(name)).text = text
    return root


def _xml_bytes(root: ET.Element) -> bytes:
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def handle_opds(
    method: str, path: str, qs: dict[str, list[str]], req_headers: dict[str, str]
) -> "ApiResponse | None":
    from .router import ApiResponse

    route = path.rstrip("/")
    if method != "GET" or route not in ("/opds", "/opds/books"):
        return None
    if not _user_from_headers(req_headers):
        return ApiResponse(status=401, body=b"Unauthorized",
                           content_type="text/plain; charset=utf-8",
                           headers={"WWW-Authenticate": _AUTH_HEADER})

    now = _iso(datetime.now(timezone.utc).timestamp())
    if route == "/opds":
        root = _feed("READER HUB", "urn:readerhub:opds", now)
        ET.SubElement(root, _tag("link"), rel="self", href="/opds", type=_OPDS_NAV_TYPE)
        entry = ET.SubElement(root, _tag("entry"))
        ET.SubElement(entry, _tag("id")).text = "urn:readerhub:opds:books"
        ET.SubElement(entry, _tag("title")).text = "Books"
        ET.SubElement(entry, _tag("updated")).text = now
        ET.SubElement(entry, _tag("link"), rel="subsection", href="/opds/books", type=_OPDS_TYPE)
        return ApiResponse(status=200, body=_xml_bytes(root), content_type=_OPDS_NAV_TYPE)

    q = _q(qs, "q").strip()
    try:
        page = max(1, min(100000, int(_q(qs, "page", "1") or 1)))
    except ValueError:
        page = 1
    where, params = "", []
    if q:
        escaped = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        like = f"%{escaped}%"
        where = "WHERE (title LIKE ? ESCAPE '\\' OR author LIKE ? ESCAPE '\\') "
        params = [like, like]
    conn = db.get_conn()
    rows = conn.execute(
        f"SELECT id, title, author, description, format, updated_at FROM books {where}"
        "ORDER BY updated_at DESC, id DESC LIMIT 50 OFFSET ?",
        [*params, (page - 1) * _PAGE_SIZE]).fetchall()
    has_next = bool(conn.execute(
        f"SELECT 1 FROM books {where}ORDER BY updated_at DESC, id DESC LIMIT 1 OFFSET ?",
        [*params, page * _PAGE_SIZE]).fetchone())
    root = _feed("READER HUB", f"urn:readerhub:opds:books:{page}", now)
    self_query = {"q": q, "page": page} if q else {"page": page}
    ET.SubElement(root, _tag("link"), rel="self",
                  href=f"/opds/books?{urlencode(self_query)}", type=_OPDS_TYPE)
    for row in rows:
        row = dict(row)
        entry = ET.SubElement(root, _tag("entry"))
        ET.SubElement(entry, _tag("id")).text = f"urn:readerhub:book:{row['id']}"
        ET.SubElement(entry, _tag("title")).text = str(row["title"] or "")
        updated = _iso(row["updated_at"])
        ET.SubElement(entry, _tag("updated")).text = updated
        author = ET.SubElement(entry, _tag("author"))
        ET.SubElement(author, _tag("name")).text = str(row["author"] or "")
        ET.SubElement(entry, _tag("summary")).text = str(row["description"] or "")
        ET.SubElement(entry, _tag("link"), rel="http://opds-spec.org/image",
                      href=f"/api/library/cover/{row['id']}?v={int(row['updated_at'] or 0)}",
                      type="image/webp")
        fmt = str(row["format"] or "").lower()
        if fmt != "dir":
            ET.SubElement(entry, _tag("link"), rel="http://opds-spec.org/acquisition",
                          href=f"/api/library/books/{row['id']}/download",
                          type=_MIME.get(fmt, "application/octet-stream"))
    if has_next:
        query = {"page": page + 1}
        if q:
            query = {"q": q, "page": page + 1}
        ET.SubElement(root, _tag("link"), rel="next",
                      href=f"/opds/books?{urlencode(query)}", type=_OPDS_TYPE)
    return ApiResponse(status=200, body=_xml_bytes(root), content_type=_OPDS_TYPE)
