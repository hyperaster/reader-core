import concurrent.futures
import json
import re
import shutil
import time
from typing import Any
from urllib.parse import quote, urljoin

from .. import config, db
from ..core import http_client
from .base import SourceAdapter
from .plugin_loader import PluginSourceAdapter
from .yaml_engine import YamlSourceAdapter, validate_yaml_source

_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,48}$")


def list_sources() -> list[dict[str, Any]]:
    rows = db.get_conn().execute(
        "SELECT * FROM sources WHERE adapter_type IN ('yaml', 'plugin') ORDER BY created_at DESC"
    ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        d = dict(r)
        d["enabled"] = bool(d["enabled"])
        d["nsfw"] = bool(d["nsfw"])
        d["use_proxy"] = bool(d["use_proxy"])
        try:
            d["config"] = json.loads(d.pop("config_json") or "{}")
        except Exception:
            d["config"] = {}
        out.append(d)
    return out


def get_source_row(source_id: str) -> dict[str, Any] | None:
    row = db.get_conn().execute("SELECT * FROM sources WHERE id = ?", (source_id,)).fetchone()
    if not row:
        return None
    return dict(row)


def build_adapter(source_id: str) -> SourceAdapter:
    row = get_source_row(source_id)
    if not row:
        raise KeyError(f"书源不存在: {source_id}")
    atype = str(row.get("adapter_type") or "yaml").lower()
    if atype == "yaml":
        return YamlSourceAdapter(row)
    if atype == "plugin":
        return PluginSourceAdapter(row)
    raise ValueError(f"不支持的书源类型: {atype}")


def make_signed_image_url(source_id: str, raw_url: str) -> str:
    if not raw_url:
        return ""
    sig = http_client.sign_proxy_url(source_id, raw_url)
    return f"/api/sources/{quote(source_id, safe='')}/image?url={quote(raw_url, safe='')}&sig={sig}"


def attach_signed_covers(source_id: str, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for it in items:
        d = dict(it)
        raw_cov = str(d.get("cover_url") or "")
        if raw_cov and raw_cov.startswith(("http://", "https://")):
            d["proxied_cover_url"] = make_signed_image_url(source_id, raw_cov)
        out.append(d)
    return out


def save_source(payload: dict[str, Any], is_update: bool = False) -> dict[str, Any]:
    atype = str(payload.get("adapter_type") or "yaml").strip().lower()
    if atype not in ("yaml", "plugin"):
        raise ValueError("仅支持 yaml 规则源与 plugin 扩展插件包")

    yaml_content = str(payload.get("yaml_content") or "")
    parsed_yaml: dict[str, Any] = {}
    if atype == "yaml":
        parsed_yaml = validate_yaml_source(yaml_content)

    sid = str(payload.get("id") or parsed_yaml.get("id") or "").strip().lower()
    if not sid:
        base_slug = re.sub(r"[^a-z0-9_-]+", "-", str(payload.get("name") or "src").lower()).strip("-") or "src"
        sid = f"{base_slug}-{int(time.time()) % 10000}"
    if not _ID_RE.match(sid):
        raise ValueError("书源 ID 需为 2~49 位小写字母、数字、下划线或连字符")

    name = str(payload.get("name") or parsed_yaml.get("name") or sid).strip()
    base_url = str(payload.get("base_url") or parsed_yaml.get("base_url") or "").strip()
    if base_url:
        http_client.validate_http_url(base_url, allow_private=False)

    lang = str(payload.get("lang") or parsed_yaml.get("lang") or "zh").strip()
    nsfw = 1 if bool(payload.get("nsfw", parsed_yaml.get("nsfw", False))) else 0
    enabled = 1 if bool(payload.get("enabled", True)) else 0
    use_proxy = 1 if bool(payload.get("use_proxy", False)) else 0
    version = str(payload.get("version") or parsed_yaml.get("version") or "0.1.0").strip()
    repo_url = str(payload.get("repo_url") or "").strip()
    cfg_obj = payload.get("config") if isinstance(payload.get("config"), dict) else {}
    now = int(time.time())

    with db.write_tx() as conn:
        conn.execute(
            """
            INSERT INTO sources (
                id, name, adapter_type, enabled, base_url, lang, nsfw,
                yaml_content, config_json, use_proxy, repo_url, version,
                last_status, last_error, last_latency_ms, last_checked_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', '', 0, 0, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name=excluded.name,
                adapter_type=excluded.adapter_type,
                enabled=excluded.enabled,
                base_url=excluded.base_url,
                lang=excluded.lang,
                nsfw=excluded.nsfw,
                yaml_content=excluded.yaml_content,
                config_json=excluded.config_json,
                use_proxy=excluded.use_proxy,
                repo_url=excluded.repo_url,
                version=excluded.version,
                updated_at=excluded.updated_at
            """,
            (
                sid,
                name,
                atype,
                enabled,
                base_url,
                lang,
                nsfw,
                yaml_content,
                json.dumps(cfg_obj, ensure_ascii=False),
                use_proxy,
                repo_url,
                version,
                now,
                now,
            ),
        )
    row = get_source_row(sid)
    assert row is not None
    row["enabled"] = bool(row["enabled"])
    row["nsfw"] = bool(row["nsfw"])
    row["use_proxy"] = bool(row["use_proxy"])
    row["config"] = json.loads(row.pop("config_json") or "{}")
    return row


def delete_source(source_id: str) -> None:
    row = get_source_row(source_id)
    with db.write_tx() as conn:
        conn.execute("DELETE FROM sources WHERE id = ?", (source_id,))
    if row and row.get("adapter_type") == "plugin":
        pdir = config.PLUGINS_DIR / source_id
        shutil.rmtree(pdir, ignore_errors=True)


def test_source(source_id: str) -> dict[str, Any]:
    adapter = build_adapter(source_id)
    ok, msg, ms = adapter.test()
    now = int(time.time())
    with db.write_tx() as conn:
        conn.execute(
            "UPDATE sources SET last_status = ?, last_error = ?, last_latency_ms = ?, last_checked_at = ? WHERE id = ?",
            ("ok" if ok else "error", "" if ok else msg[:300], ms, now, source_id),
        )
    return {"id": source_id, "ok": ok, "message": msg, "latency_ms": ms}


def test_all_sources() -> list[dict[str, Any]]:
    ids = [s["id"] for s in list_sources() if s["enabled"]]
    if not ids:
        return []
    out: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, len(ids))) as ex:
        futs = {ex.submit(test_source, sid): sid for sid in ids}
        for fut in concurrent.futures.as_completed(futs):
            sid = futs[fut]
            try:
                out.append(fut.result())
            except Exception as exc:
                out.append({"id": sid, "ok": False, "message": str(exc), "latency_ms": 0})
    return out


def aggregate_search(query: str, source_ids: list[str] | None = None, page: int = 1) -> dict[str, Any]:
    enabled = [s for s in list_sources() if s["enabled"]]
    if source_ids:
        wanted = set(source_ids)
        enabled = [s for s in enabled if s["id"] in wanted]
    if not enabled:
        return {"items": [], "errors": []}

    results: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []

    def _run(sid: str) -> list[dict[str, Any]]:
        ad = build_adapter(sid)
        return attach_signed_covers(sid, ad.search(query=query, page=page))

    with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, len(enabled))) as ex:
        futs = {ex.submit(_run, s["id"]): s for s in enabled}
        for fut in concurrent.futures.as_completed(futs):
            src = futs[fut]
            try:
                results.extend(fut.result())
            except Exception as exc:
                errors.append({"source_id": src["id"], "source_name": src["name"], "error": str(exc)})
    return {"items": results, "errors": errors}


def list_repos() -> list[dict[str, Any]]:
    rows = db.get_conn().execute("SELECT * FROM source_repos ORDER BY id DESC").fetchall()
    return [dict(r) for r in rows]


def add_repo(url: str, name: str = "") -> dict[str, Any]:
    clean_url = http_client.validate_http_url(url, allow_private=False)
    now = int(time.time())
    rname = name.strip() or clean_url.split("/")[2]
    with db.write_tx() as conn:
        conn.execute(
            """
            INSERT INTO source_repos (name, url, item_count, last_synced_at, last_error, created_at)
            VALUES (?, ?, 0, 0, '', ?)
            ON CONFLICT(url) DO UPDATE SET name=excluded.name
            """,
            (rname, clean_url, now),
        )
        row = conn.execute("SELECT * FROM source_repos WHERE url = ?", (clean_url,)).fetchone()
    assert row is not None
    return dict(row)


def delete_repo(repo_id: int) -> None:
    with db.write_tx() as conn:
        conn.execute("DELETE FROM source_repos WHERE id = ?", (repo_id,))


def fetch_repo_catalog(repo_id: int, use_proxy: bool = False) -> dict[str, Any]:
    row = db.get_conn().execute("SELECT * FROM source_repos WHERE id = ?", (repo_id,)).fetchone()
    if not row:
        raise KeyError("扩展仓库不存在")
    url = str(row["url"])
    now = int(time.time())
    try:
        st, data, _ = http_client.fetch_json(url, timeout=18.0, use_proxy=use_proxy, allow_private=False)
        if st >= 400:
            raise RuntimeError(f"HTTP {st}")
        raw_items = data.get("sources") if isinstance(data, dict) else (data if isinstance(data, list) else [])
        items: list[dict[str, Any]] = []
        for it in raw_items or []:
            if not isinstance(it, dict):
                continue
            item = dict(it)
            for k in ("yaml_url", "download_url"):
                if item.get(k) and not str(item[k]).startswith(("http://", "https://")):
                    item[k] = urljoin(url, str(item[k]))
            # Mark whether compatible with pure-Python engine (YAML / Python ZIP vs Android APK)
            is_apk = bool(item.get("apk")) and not item.get("yaml_url") and not item.get("download_url")
            item["compatible"] = not is_apk
            items.append(item)
        with db.write_tx() as conn:
            conn.execute(
                "UPDATE source_repos SET item_count = ?, last_synced_at = ?, last_error = '' WHERE id = ?",
                (len(items), now, repo_id),
            )
        return {"repo": dict(row), "items": items}
    except Exception as exc:
        with db.write_tx() as conn:
            conn.execute(
                "UPDATE source_repos SET last_synced_at = ?, last_error = ? WHERE id = ?",
                (now, str(exc)[:300], repo_id),
            )
        raise


def fetch_proxied_image(source_id: str, target_url: str, sig: str) -> tuple[bytes, str]:
    if not http_client.verify_proxy_url(source_id, target_url, sig):
        raise PermissionError("图片代理签名校验失败")
    http_client.validate_http_url(target_url, allow_private=False)
    ad = build_adapter(source_id)
    st, hdrs, raw, _ = http_client.fetch(
        target_url,
        headers=ad.image_headers(),
        timeout=25.0,
        use_proxy=ad.use_proxy,
        allow_private=False,
    )
    if st >= 400:
        raise RuntimeError(f"图片代理失败 HTTP {st}")
    ctype = hdrs.get("content-type", "image/jpeg").split(";", 1)[0].strip()
    if not ctype.startswith("image/"):
        ctype = "image/jpeg"
    return raw, ctype
