import concurrent.futures
import json
import re
import shutil
import time
from typing import Any
from urllib.parse import quote

from .. import config, db
from ..core import http_client
from .base import SourceAdapter
from .plugin_loader import PluginSourceAdapter, read_plugin_manifest
from .yaml_engine import YamlSourceAdapter, validate_yaml_source

_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,48}$")
_SECRET_KEY_RE = re.compile(r"(password|passwd|token|secret|cookie|api_?key)", re.IGNORECASE)


def _hydrate_source(row: Any, include_secrets: bool = True) -> dict[str, Any]:
    d = dict(row)
    d["enabled"] = bool(d["enabled"])
    d["nsfw"] = bool(d["nsfw"])
    d["use_proxy"] = bool(d["use_proxy"])
    try:
        cfg = json.loads(d.pop("config_json") or "{}")
    except Exception:
        cfg = {}
    if not isinstance(cfg, dict):
        cfg = {}
    mf = read_plugin_manifest(str(d["id"])) if d.get("adapter_type") == "plugin" else {}
    schema = mf.get("config_schema") if isinstance(mf.get("config_schema"), list) else []
    d["description"] = str(mf.get("description") or "")
    d["config_schema"] = schema
    if include_secrets:
        secret_keys = {str(f.get("key") or "") for f in schema if isinstance(f, dict) and f.get("type") == "password"}
        schema_keys = {str(f.get("key") or "") for f in schema if isinstance(f, dict) and f.get("key")}
        masked: dict[str, Any] = {}
        for k, v in cfg.items():
            if schema_keys and k not in schema_keys:
                continue
            if k in secret_keys or _SECRET_KEY_RE.search(str(k)):
                masked[k] = "__KEEP__" if v else ""
            else:
                masked[k] = v
        d["config"] = masked
    else:
        d["config"] = {}
    return d


def list_sources(include_secrets: bool = True) -> list[dict[str, Any]]:
    rows = db.get_conn().execute(
        "SELECT * FROM sources WHERE adapter_type IN ('yaml', 'plugin') ORDER BY created_at DESC"
    ).fetchall()
    return [_hydrate_source(r, include_secrets=include_secrets) for r in rows]


def get_source_row(source_id: str) -> dict[str, Any] | None:
    row = db.get_conn().execute("SELECT * FROM sources WHERE id = ?", (source_id,)).fetchone()
    if not row:
        return None
    return dict(row)


def build_adapter(source_id: str) -> SourceAdapter:
    row = get_source_row(source_id)
    if not row:
        raise KeyError(f"扩展书源不存在: {source_id}")
    atype = str(row.get("adapter_type") or "plugin").lower()
    if atype == "plugin":
        return PluginSourceAdapter(row)
    if atype == "yaml":
        return YamlSourceAdapter(row)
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
    existing = get_source_row(str(payload.get("id") or "").strip().lower()) if is_update else None
    atype = str(payload.get("adapter_type") or (existing["adapter_type"] if existing else "plugin")).strip().lower()
    if atype not in ("yaml", "plugin"):
        raise ValueError("仅支持 plugin 扩展插件包与 yaml 规则源")

    yaml_content = str(payload.get("yaml_content") if "yaml_content" in payload else (existing["yaml_content"] if existing else ""))
    parsed_yaml: dict[str, Any] = {}
    if atype == "yaml":
        parsed_yaml = validate_yaml_source(yaml_content)

    sid = str(payload.get("id") or parsed_yaml.get("id") or "").strip().lower()
    if not sid:
        base_slug = re.sub(r"[^a-z0-9_-]+", "-", str(payload.get("name") or "src").lower()).strip("-") or "src"
        sid = f"{base_slug}-{int(time.time()) % 10000}"
    if not _ID_RE.match(sid):
        raise ValueError("书源 ID 需为 2~49 位小写字母、数字、下划线或连字符")

    name = str(payload.get("name") if payload.get("name") is not None else (existing["name"] if existing else parsed_yaml.get("name") or sid)).strip()
    base_url = str(
        payload.get("base_url")
        if payload.get("base_url") is not None
        else (existing["base_url"] if existing else parsed_yaml.get("base_url") or "")
    ).strip()
    if base_url:
        http_client.validate_http_url(base_url, allow_private=False, skip_dns=True)

    lang = str(payload.get("lang") if payload.get("lang") is not None else (existing["lang"] if existing else parsed_yaml.get("lang") or "zh")).strip()
    nsfw = 1 if bool(payload.get("nsfw", existing["nsfw"] if existing else parsed_yaml.get("nsfw", False))) else 0
    enabled = 1 if bool(payload.get("enabled", existing["enabled"] if existing else True)) else 0
    use_proxy = 1 if bool(payload.get("use_proxy", existing["use_proxy"] if existing else False)) else 0
    version = str(payload.get("version") if payload.get("version") is not None else (existing["version"] if existing else parsed_yaml.get("version") or "0.1.0")).strip()

    # Merge config cleanly so updating enabled/proxy or reinstalling plugin zip preserves saved credentials!
    old_cfg: dict[str, Any] = {}
    prev_row = existing or get_source_row(sid)
    if prev_row:
        try:
            old_cfg = json.loads(prev_row.get("config_json") or "{}")
        except Exception:
            old_cfg = {}
    if isinstance(payload.get("config"), dict):
        merged_cfg = dict(old_cfg)
        for k, v in payload["config"].items():
            # Preserve existing secret if frontend sends empty string placeholder "__KEEP__"
            if v == "__KEEP__" and k in old_cfg:
                continue
            merged_cfg[k] = v
    else:
        merged_cfg = old_cfg

    now = int(time.time())
    with db.write_tx() as conn:
        conn.execute(
            """
            INSERT INTO sources (
                id, name, adapter_type, enabled, base_url, lang, nsfw,
                yaml_content, config_json, use_proxy, repo_url, version,
                last_status, last_error, last_latency_ms, last_checked_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 'unknown', '', 0, 0, ?, ?)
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
                json.dumps(merged_cfg, ensure_ascii=False),
                use_proxy,
                version,
                now,
                now,
            ),
        )
    row = get_source_row(sid)
    assert row is not None
    return _hydrate_source(row, include_secrets=True)


def delete_source(source_id: str) -> None:
    row = get_source_row(source_id)
    with db.write_tx() as conn:
        conn.execute("DELETE FROM sources WHERE id = ?", (source_id,))
    if row and row.get("adapter_type") == "plugin":
        pdir = config.PLUGINS_DIR / source_id
        shutil.rmtree(pdir, ignore_errors=True)


def reload_plugins_dir() -> dict[str, Any]:
    """Scan /data/sources/plugins/ and register any newly placed plugin folders cleanly."""
    config.ensure_dirs()
    loaded = 0
    errors: list[str] = []
    for entry in sorted(config.PLUGINS_DIR.iterdir()):
        if not entry.is_dir():
            continue
        mf_path = entry / "manifest.json"
        py_path = entry / "source.py"
        if not mf_path.is_file() or not py_path.is_file():
            continue
        try:
            mf = json.loads(mf_path.read_text(encoding="utf-8"))
            pid = str(mf.get("id") or entry.name).strip().lower()
            if not _ID_RE.match(pid):
                continue
            save_source(
                {
                    "id": pid,
                    "name": mf.get("name") or pid,
                    "adapter_type": "plugin",
                    "base_url": mf.get("base_url") or "",
                    "lang": mf.get("lang") or "zh",
                    "nsfw": bool(mf.get("nsfw", False)),
                    "version": str(mf.get("version") or "0.1.0"),
                    "use_proxy": bool(mf.get("use_proxy", False)) if not get_source_row(pid) else bool(get_source_row(pid)["use_proxy"]),
                    "enabled": True if not get_source_row(pid) else bool(get_source_row(pid)["enabled"]),
                },
                is_update=bool(get_source_row(pid)),
            )
            loaded += 1
        except Exception as exc:
            errors.append(f"{entry.name}: {exc}")
    return {"loaded": loaded, "errors": errors}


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
    ids = [s["id"] for s in list_sources(include_secrets=False) if s["enabled"]]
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
    enabled = [s for s in list_sources(include_secrets=False) if s["enabled"]]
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


def fetch_proxied_image(source_id: str, target_url: str, sig: str) -> tuple[bytes, str]:
    if not http_client.verify_proxy_url(source_id, target_url, sig):
        raise PermissionError("图片代理签名校验失败")
    ad = build_adapter(source_id)
    http_client.validate_http_url(target_url, allow_private=False, skip_dns=ad.use_proxy)
    st, hdrs, raw, _ = http_client.fetch(
        target_url,
        headers=ad.image_headers(target_url),
        timeout=25.0,
        use_proxy=ad.use_proxy,
        allow_private=False,
    )
    if st >= 400:
        raise RuntimeError(f"图片代理失败 HTTP {st}")
    ctype = hdrs.get("content-type", "image/jpeg").split(";", 1)[0].strip()
    if not ctype.startswith("image/"):
        ctype = "image/jpeg"
    raw, ctype = ad.process_image(target_url, raw, ctype)
    return raw, ctype
