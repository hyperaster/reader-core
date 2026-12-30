from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import PurePosixPath
from typing import Any

from . import normalize_http_url
from .gql import SuwayomiError, graphql, graphql_multipart, is_missing_graphql_feature, make_proxy_image_url, proxy_image, rest_upload_apk, test_connection

_APK_MAX = 50 * 1024 * 1024
_EXT_FIELDS = "pkgName name lang versionName versionCode iconUrl isNsfw isInstalled hasUpdate isObsolete apkName storeIndexUrl repo"
_EXT_QUERY = f"query {{ extensions {{ nodes {{ {_EXT_FIELDS} }} }} }}"
_EXT_FETCH_QUERY = f"mutation {{ fetchExtensions(input: {{}}) {{ extensions {{ {_EXT_FIELDS} }} }} }}"
_EXT_UPDATE_QUERY = f"mutation($input: UpdateExtensionInput!) {{ updateExtension(input: $input) {{ extension {{ {_EXT_FIELDS} }} }} }}"
_EXT_UPLOAD_QUERY = f"mutation($file: Upload!) {{ installExternalExtension(input: {{ extensionFile: $file }}) {{ extension {{ {_EXT_FIELDS} }} }} }}"

def _dict(v: Any) -> dict[str, Any]: return v if isinstance(v, dict) else {}
def _nodes(data: dict[str, Any], key: str, field: str = "nodes") -> list[dict[str, Any]]:
    rows = _dict(data.get(key)).get(field) or []
    return [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else []
def _repo_url(url: str) -> str:
    return normalize_http_url(url, label="index_url", allow_query=True)

def _legacy_repos() -> list[str]:
    repos = _dict(graphql("query { settings { extensionRepos } }").get("settings")).get("extensionRepos") or []
    return [u for u in repos if isinstance(u, str) and u] if isinstance(repos, list) else []

def _save_legacy_repos(repos: list[str]) -> None:
    graphql("mutation($input: SetSettingsInput!) { setSettings(input: $input) { settings { extensionRepos } } }", {"input": {"settings": {"extensionRepos": repos}}})

def list_repos() -> list[dict[str, Any]]:
    try:
        data = graphql("query { extensionStores { nodes { name badgeLabel indexUrl extensionListUrl isLegacy contactWebsite } } }")
        if not isinstance(data.get("extensionStores"), dict): raise SuwayomiError("extensionStores 不可用")
        return _nodes(data, "extensionStores")
    except SuwayomiError as exc:
        if not is_missing_graphql_feature(exc):
            raise
        return [{"indexUrl": u, "name": "", "badgeLabel": "", "isLegacy": True} for u in _legacy_repos()]

def add_repo(index_url: str) -> list[dict[str, Any]]:
    url = _repo_url(index_url)
    try:
        graphql("mutation($input: AddExtensionStoreInput!) { addExtensionStore(input: $input) { extensionStore { indexUrl } } }", {"input": {"indexUrl": url}})
    except SuwayomiError as exc:
        if not is_missing_graphql_feature(exc):
            raise
        repos = _legacy_repos()
        if url not in repos: repos.append(url)
        _save_legacy_repos(repos)
    return list_repos()

def remove_repo(index_url: str) -> list[dict[str, Any]]:
    url = _repo_url(index_url)
    try:
        graphql("mutation($input: RemoveExtensionStoreInput!) { removeExtensionStore(input: $input) { extensionStore { indexUrl } } }", {"input": {"indexUrl": url}})
    except SuwayomiError as exc:
        if not is_missing_graphql_feature(exc):
            raise
        _save_legacy_repos([u for u in _legacy_repos() if u != url])
    return list_repos()

def _norm_ext(e: dict[str, Any]) -> dict[str, Any]:
    vc = e.get("versionCode") if e.get("versionCode") is not None else e.get("versionCodeLong")
    return {"pkg_name": str(e.get("pkgName") or ""), "name": str(e.get("name") or ""), "lang": str(e.get("lang") or ""),
            "version_name": str(e.get("versionName") or ""), "version_code": int(vc or 0),
            "icon_url": make_proxy_image_url(str(e.get("iconUrl") or "")), "is_nsfw": bool(e.get("isNsfw")),
            "is_installed": bool(e.get("isInstalled")), "has_update": bool(e.get("hasUpdate")),
            "is_obsolete": bool(e.get("isObsolete")), "apk_name": str(e.get("apkName") or ""),
            "repo": str(e.get("storeIndexUrl") or e.get("repo") or "")}

def list_extensions(refresh: bool = False) -> list[dict[str, Any]]:
    data = graphql(_EXT_FETCH_QUERY if refresh else _EXT_QUERY)
    rows = _nodes(data, "fetchExtensions", "extensions") if refresh else _nodes(data, "extensions")
    return [_norm_ext(e) for e in rows]

def update_extension(pkg_name: str, action: str) -> dict[str, Any]:
    if action not in ("install", "update", "uninstall"): raise ValueError("action 必须是 install、update 或 uninstall")
    data = graphql(_EXT_UPDATE_QUERY, {"input": {"id": str(pkg_name), "patch": {action: True}}}, timeout=120)
    return _norm_ext(_dict(_dict(data.get("updateExtension")).get("extension")))

def install_external_apk(filename: str, apk_bytes: bytes) -> dict[str, Any]:
    name = str(filename or "").strip()
    name = PurePosixPath(name.replace("\\", "/")).name
    if not name.lower().endswith(".apk"): raise ValueError("仅支持上传 .apk 扩展包")
    raw = bytes(apk_bytes) if isinstance(apk_bytes, (bytes, bytearray, memoryview)) else b""
    if not raw or len(raw) > _APK_MAX: raise ValueError("APK 大小必须在 1 字节到 50MB 之间")
    try:
        data = graphql_multipart(_EXT_UPLOAD_QUERY, {"file": None}, "variables.file", name, raw)
    except SuwayomiError as exc:
        if not (
            is_missing_graphql_feature(exc)
            or exc.upstream_status in (400, 404, 405, 415, 501)
        ):
            raise
        rest_upload_apk(name, raw)
        return _norm_ext({
            "pkgName": "", "name": "", "lang": "", "versionName": "", "versionCode": 0,
            "iconUrl": "", "isInstalled": True, "hasUpdate": False, "isObsolete": False,
            "apkName": name, "storeIndexUrl": "",
        })
    ext = _dict(_dict(data.get("installExternalExtension")).get("extension"))
    return _norm_ext(ext)

def list_sources() -> list[dict[str, Any]]:
    data = graphql("query { sources { nodes { id name lang iconUrl supportsLatest isConfigurable isNsfw displayName } } }")
    out = []
    for s in _nodes(data, "sources"):
        if str(s.get("id")) == "0": continue
        out.append({"id": str(s.get("id") or ""), "name": str(s.get("name") or ""), "display_name": str(s.get("displayName") or ""),
                    "lang": str(s.get("lang") or ""), "icon_url": make_proxy_image_url(str(s.get("iconUrl") or "")),
                    "supports_latest": bool(s.get("supportsLatest")), "is_configurable": bool(s.get("isConfigurable")),
                    "nsfw": bool(s.get("isNsfw")), "enabled": True})
    return out

_PREF_FIELDS = (
    "__typename "
    "... on CheckBoxPreference { cbKey: key cbTitle: title cbSummary: summary cbValue: currentValue cbDefault: default } "
    "... on SwitchPreference { swKey: key swTitle: title swSummary: summary swValue: currentValue swDefault: default } "
    "... on ListPreference { listKey: key listTitle: title listSummary: summary listValue: currentValue listDefault: default listEntries: entries listEntryValues: entryValues } "
    "... on MultiSelectListPreference { multiKey: key multiTitle: title multiSummary: summary multiValue: currentValue multiDefault: default multiEntries: entries multiEntryValues: entryValues } "
    "... on EditTextPreference { editKey: key editTitle: title editSummary: summary editValue: currentValue editDefault: default }"
)
_PREF_ALIASES = {
    "CheckBoxPreference": "cb",
    "SwitchPreference": "sw",
    "ListPreference": "list",
    "MultiSelectListPreference": "multi",
    "EditTextPreference": "edit",
}

_FILTER_LEAF_FIELDS = (
    "__typename "
    "... on HeaderFilter { name } "
    "... on SeparatorFilter { name } "
    "... on CheckBoxFilter { name checkDefault: default } "
    "... on TriStateFilter { name triDefault: default } "
    "... on TextFilter { name textDefault: default } "
    "... on SelectFilter { name selectDefault: default values } "
    "... on SortFilter { name sortDefault: default { ascending index } values }"
)
_FILTER_FIELDS = (
    f"{_FILTER_LEAF_FIELDS} "
    f"... on GroupFilter {{ name filters {{ {_FILTER_LEAF_FIELDS} }} }}"
)
_FILTERS_QUERY = (
    f"query($id: LongString!) {{ source(id: $id) {{ filters {{ {_FILTER_FIELDS} }} }} }}"
)

def _pref_get(p: dict[str, Any], prefix: str, field: str, *fallbacks: str) -> Any:
    names = [f"{prefix}{field}"] if prefix else []
    names.extend(fallbacks)
    for name in names:
        value = p.get(name)
        if value is not None:
            return value
    return None

def _norm_pref(p: dict[str, Any], pos: int) -> dict[str, Any]:
    raw_type = p.get("__typename")
    if raw_type is None or raw_type == "":
        raw_type = p.get("type")
    typename = str(raw_type) if raw_type is not None else ""
    prefix = _PREF_ALIASES.get(typename, "")
    key = _pref_get(p, prefix, "Key", "key")
    title = _pref_get(p, prefix, "Title", "title")
    summary = _pref_get(p, prefix, "Summary", "summary")
    raw_entries = _pref_get(p, prefix, "Entries", "entries")
    raw_entry_values = _pref_get(p, prefix, "EntryValues", "entryValues", "entry_values")
    return {
        "position": pos,
        "type": typename,
        "key": "" if key is None else str(key),
        "title": "" if title is None else str(title),
        "summary": "" if summary is None else str(summary),
        "value": _pref_get(p, prefix, "Value", "currentValue", "value", "text"),
        "default": _pref_get(p, prefix, "Default", "default"),
        "entries": list(raw_entries) if isinstance(raw_entries, (list, tuple)) else [],
        "entry_values": list(raw_entry_values) if isinstance(raw_entry_values, (list, tuple)) else [],
    }
def _norm_prefs(raw: Any) -> list[dict[str, Any]]:
    return [_norm_pref(p, i) for i, p in enumerate(raw) if isinstance(p, dict)] if isinstance(raw, list) else []

def get_source_preferences(source_id: str) -> list[dict[str, Any]]:
    q = f"query($id: LongString!) {{ source(id: $id) {{ preferences {{ {_PREF_FIELDS} }} }} }}"
    return _norm_prefs(_dict(graphql(q, {"id": str(source_id)}).get("source")).get("preferences"))

def update_source_preference(source_id: str, position: int, change: dict[str, Any]) -> list[dict[str, Any]]:
    q = f"mutation($input: UpdateSourcePreferenceInput!) {{ updateSourcePreference(input: $input) {{ preferences {{ {_PREF_FIELDS} }} }} }}"
    payload = {**(change or {}), "position": int(position)}
    p = _dict(graphql(q, {"input": {"source": str(source_id), "change": payload}}).get("updateSourcePreference"))
    raw_prefs = p.get("preferences")
    if raw_prefs is None:
        raw_prefs = _dict(p.get("source")).get("preferences")
    return _norm_prefs(raw_prefs)

def _filter_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError, OverflowError):
        return None

def _norm_filter_default(raw: dict[str, Any], typename: str) -> Any:
    if typename == "CheckBoxFilter":
        value = raw.get("checkDefault", raw.get("default"))
        return value if isinstance(value, bool) or value is None else bool(value)
    if typename == "TriStateFilter":
        value = raw.get("triDefault", raw.get("default"))
        if isinstance(value, str):
            candidate = value.upper()
            if candidate in ("IGNORE", "INCLUDE", "EXCLUDE"):
                return candidate
        return None
    if typename == "TextFilter":
        value = raw.get("textDefault", raw.get("default"))
        return None if value is None else str(value)
    if typename == "SelectFilter":
        return _filter_int(raw.get("selectDefault", raw.get("default")))
    if typename == "SortFilter":
        value = raw.get("sortDefault", raw.get("default"))
        if not isinstance(value, dict):
            return None
        index = _filter_int(value.get("index"))
        return {"ascending": bool(value.get("ascending")), "index": 0 if index is None else index}
    return None

def _norm_filter(raw: Any, position: int) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    typename = str(raw.get("__typename") or raw.get("type") or "")
    raw_values = raw.get("values")
    return {
        "position": position,
        "type": typename,
        "name": str(raw.get("name") or ""),
        "default": _norm_filter_default(raw, typename),
        "values": list(raw_values) if isinstance(raw_values, (list, tuple)) else [],
        "filters": _norm_filters(raw.get("filters")) if typename == "GroupFilter" else [],
    }

def _norm_filters(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    for position, item in enumerate(raw):
        normalized = _norm_filter(item, position)
        if normalized is not None:
            out.append(normalized)
    return out

def get_source_filters(source_id: str) -> list[dict[str, Any]]:
    source = _dict(graphql(_FILTERS_QUERY, {"id": str(source_id)}).get("source"))
    return _norm_filters(source.get("filters"))

def _sanitize_filter_change(item: Any, depth: int = 0) -> dict[str, Any] | None:
    if depth > 2 or not isinstance(item, dict):
        return None
    position = item.get("position")
    if isinstance(position, bool) or not isinstance(position, int) or position < 0:
        return None
    out: dict[str, Any] = {"position": position}

    if "checkBoxState" in item:
        value = item["checkBoxState"]
        if not isinstance(value, bool):
            return None
        out["checkBoxState"] = value

    if "triState" in item:
        value = item["triState"]
        if not isinstance(value, str) or value not in ("IGNORE", "INCLUDE", "EXCLUDE"):
            return None
        out["triState"] = value

    if "textState" in item:
        value = item["textState"]
        if not isinstance(value, str):
            return None
        out["textState"] = value

    if "selectState" in item:
        value = item["selectState"]
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            return None
        out["selectState"] = value

    if "sortState" in item:
        value = item["sortState"]
        if not isinstance(value, dict):
            return None
        index = value.get("index")
        ascending = value.get("ascending")
        if isinstance(index, bool) or not isinstance(index, int):
            return None
        if not isinstance(ascending, bool):
            return None
        out["sortState"] = {"index": index, "ascending": ascending}

    if "groupChange" in item:
        child = _sanitize_filter_change(item["groupChange"], depth + 1)
        if child is None:
            return None
        out["groupChange"] = child

    return out

def fetch_source_manga(source_id: str, mode: str, page: int = 1, query: str = "", filters: list[dict[str, Any]] | None = None, timeout: float = 30.0) -> dict[str, Any]:
    if mode not in ("POPULAR", "LATEST", "SEARCH"): raise ValueError("mode 必须是 POPULAR、LATEST 或 SEARCH")
    q = "mutation($input: FetchSourceMangaInput!) { fetchSourceManga(input: $input) { hasNextPage mangas { id sourceId title author thumbnailUrl status genre } } }"
    payload: dict[str, Any] = {"source": str(source_id), "type": mode, "page": int(page), "query": str(query or "")}
    if filters:
        sanitized_filters = []
        for item in filters:
            change = _sanitize_filter_change(item)
            if change is not None:
                sanitized_filters.append(change)
        if sanitized_filters:
            payload["filters"] = sanitized_filters
    p = _dict(graphql(q, {"input": payload}, timeout=timeout).get("fetchSourceManga"))
    items = []
    for m in (p.get("mangas") or []) if isinstance(p.get("mangas"), list) else []:
        if not isinstance(m, dict): continue
        cover = str(m.get("thumbnailUrl") or ""); sid = m.get("sourceId")
        items.append({"remote_id": str(m.get("id") or ""), "source_id": str(source_id if sid is None else sid),
                      "title": str(m.get("title") or ""), "author": str(m.get("author") or ""),
                      "cover_url": cover, "proxied_cover_url": make_proxy_image_url(cover),
                      "status": str(m.get("status") or ""), "genres": list(m.get("genre") or m.get("genres") or [])})
    return {"items": items, "has_more": bool(p.get("hasNextPage"))}

def search_all_sources(query: str, lang: str = "", limit_sources: int = 12) -> list[dict[str, Any]]:
    sources = list_sources(); key = str(lang or "").strip().lower()
    if key: sources = [s for s in sources if str(s.get("lang") or "").strip().lower() == key]
    selected = sources[: max(0, int(limit_sources))]
    if not selected: return []
    def _one(src: dict[str, Any]) -> dict[str, Any]:
        sid = str(src.get("id") or ""); name = str(src.get("display_name") or src.get("name") or sid); sl = str(src.get("lang") or "")
        try: return {"source_id": sid, "source_name": name, "lang": sl, "ok": True, "items": fetch_source_manga(sid, "SEARCH", query=query, timeout=12.0).get("items") or [], "error": ""}
        except Exception as exc: return {"source_id": sid, "source_name": name, "lang": sl, "ok": False, "items": [], "error": str(exc)}
    pool = ThreadPoolExecutor(max_workers=6); jobs = [(pool.submit(_one, src), src) for src in selected]
    out = []; deadline = time.monotonic() + 12.0
    try:
        for fut, src in jobs:
            sid = str(src.get("id") or ""); name = str(src.get("display_name") or src.get("name") or sid); sl = str(src.get("lang") or "")
            try:
                out.append(fut.result(timeout=max(0.0, deadline - time.monotonic())))
            except TimeoutError:
                out.append({"source_id": sid, "source_name": name, "lang": sl, "ok": False, "items": [], "error": "搜索超时 (timeout 12s)"})
            except Exception as exc:
                out.append({"source_id": sid, "source_name": name, "lang": sl, "ok": False, "items": [], "error": str(exc)})
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    return out

def get_manga_detail(manga_id: str | int) -> dict[str, Any]:
    q = "mutation($input: FetchMangaInput!) { fetchManga(input: $input) { manga { id sourceId title author artist description genre status realUrl thumbnailUrl } } }"
    m = _dict(_dict(graphql(q, {"input": {"id": int(manga_id)}}).get("fetchManga")).get("manga")); cover = str(m.get("thumbnailUrl") or "")
    return {"remote_id": str(m.get("id") or ""), "source_id": str(m.get("sourceId") or ""), "title": str(m.get("title") or ""),
            "author": str(m.get("author") or ""), "artist": str(m.get("artist") or ""), "description": str(m.get("description") or ""),
            "tags": list(m.get("genre") or []), "status": str(m.get("status") or ""), "real_url": str(m.get("realUrl") or ""),
            "cover_url": cover, "proxied_cover_url": make_proxy_image_url(cover)}

def get_manga_chapters(manga_id: str | int) -> list[dict[str, Any]]:
    q = "mutation($input: FetchChaptersInput!) { fetchChapters(input: $input) { chapters { id name chapterNumber uploadDate scanlator pageCount sourceOrder } } }"
    rows = _dict(graphql(q, {"input": {"mangaId": int(manga_id)}}).get("fetchChapters")).get("chapters") or []
    out = [{"remote_chapter_id": str(c.get("id") or ""), "title": str(c.get("name") or ""), "chapter_num": float(c.get("chapterNumber") or 0),
            "published_at": int(c.get("uploadDate") or 0), "scanlator": str(c.get("scanlator") or ""),
            "page_count": int(c.get("pageCount") or 0), "source_order": int(c.get("sourceOrder") or 0)}
           for c in (rows if isinstance(rows, list) else []) if isinstance(c, dict)]
    out.sort(key=lambda c: (c["source_order"], c["chapter_num"])); return out

def get_chapter_pages(chapter_id: str | int) -> list[dict[str, Any]]:
    q = "mutation($input: FetchChapterPagesInput!) { fetchChapterPages(input: $input) { pages } }"
    rows = _dict(graphql(q, {"input": {"chapterId": int(chapter_id)}}, timeout=60).get("fetchChapterPages")).get("pages") or []
    return [{"index": i, "raw_url": raw, "url": make_proxy_image_url(raw)} for i, raw in enumerate(str(p) for p in (rows if isinstance(rows, list) else []))]
