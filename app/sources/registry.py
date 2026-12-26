import concurrent.futures
import json
import re
import shutil
import time
from typing import Any
from urllib.parse import quote, urljoin, urlparse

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
        schema_keys = {str(f.get("key") or "") for f in schema if isinstance(f, dict) and f.get("key")}
        exposed: dict[str, Any] = {}
        for k, v in cfg.items():
            if schema_keys and k not in schema_keys:
                continue
            exposed[k] = "" if v is None else str(v)
        d["config"] = exposed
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


def normalize_image_url(raw_url: str, base_url: str = "") -> str:
    u = (raw_url or "").strip()
    if not u:
        return ""
    if u.startswith("data:image/"):
        return u
    if u.startswith("//"):
        scheme = "https"
        if base_url:
            p = urlparse(base_url)
            if p.scheme in ("http", "https"):
                scheme = p.scheme
        return f"{scheme}:{u}"
    if u.startswith(("http://", "https://")):
        return u
    if base_url:
        return urljoin(base_url.rstrip("/") + "/", u)
    return ""


def make_signed_image_url(source_id: str, raw_url: str, base_url: str = "") -> str:
    norm = normalize_image_url(raw_url, base_url)
    if not norm:
        return ""
    if norm.startswith("data:image/"):
        return norm
    sig = http_client.sign_proxy_url(source_id, norm)
    return f"/api/sources/{quote(source_id, safe='')}/image?url={quote(norm, safe='')}&sig={sig}"


def attach_signed_covers(source_id: str, items: list[dict[str, Any]], base_url: str = "") -> list[dict[str, Any]]:
    resolved_base = base_url
    if not resolved_base:
        row = get_source_row(source_id)
        if row:
            resolved_base = str(row.get("base_url") or "")
    out: list[dict[str, Any]] = []
    for it in items:
        d = dict(it)
        raw_cov = str(d.get("cover_url") or d.get("cover") or d.get("thumb") or "").strip()
        norm_cov = normalize_image_url(raw_cov, resolved_base)
        if norm_cov:
            d["cover_url"] = norm_cov
            d["proxied_cover_url"] = make_signed_image_url(source_id, norm_cov, resolved_base)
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


def _sniff_image_mime(raw: bytes, fallback: str = "image/jpeg") -> str:
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    if raw.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(raw) >= 12 and raw[4:8] == b"ftyp" and b"avif" in raw[8:16]:
        return "image/avif"
    return fallback


def fetch_proxied_image(source_id: str, target_url: str, sig: str) -> tuple[bytes, str]:
    if not http_client.verify_proxy_url(source_id, target_url, sig):
        raise PermissionError("图片代理签名校验失败")
    ad = build_adapter(source_id)
    target_norm = normalize_image_url(target_url, ad.base_url)
    if not target_norm:
        raise ValueError("无效的图片地址")
    http_client.validate_http_url(target_norm, allow_private=False, skip_dns=ad.use_proxy)

    parsed_target = urlparse(target_norm)
    target_origin = f"{parsed_target.scheme}://{parsed_target.netloc}/"

    base_hdrs: dict[str, str] = {
        "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    plugin_hdrs = ad.image_headers(target_norm) or {}
    base_hdrs.update(plugin_hdrs)
    if not any(k.lower() == "referer" for k in base_hdrs):
        base_hdrs["Referer"] = (ad.base_url + "/") if ad.base_url else target_origin

    attempts: list[dict[str, str]] = [base_hdrs]
    # Fallback 1: strip Referer (CDNs that reject foreign referer)
    no_ref = {k: v for k, v in base_hdrs.items() if k.lower() != "referer"}
    attempts.append(no_ref)
    # Fallback 2: target's own origin as Referer
    if base_hdrs.get("Referer", "").rstrip("/") != target_origin.rstrip("/"):
        attempts.append({**no_ref, "Referer": target_origin})

    last_st = 0
    raw = b""
    hdrs: dict[str, str] = {}
    for attempt_hdrs in attempts:
        st, rh, data, _ = http_client.fetch(
            target_norm,
            headers=attempt_hdrs,
            timeout=25.0,
            use_proxy=ad.use_proxy,
            allow_private=False,
        )
        last_st = st
        if 200 <= st < 300 and data:
            raw = data
            hdrs = rh
            break
        if st not in (400, 401, 403):
            break

    if not raw or last_st >= 400:
        raise RuntimeError(f"图片代理失败 HTTP {last_st}")
    ctype = hdrs.get("content-type", "").split(";", 1)[0].strip().lower()
    if not ctype.startswith("image/"):
        ctype = _sniff_image_mime(raw, "image/jpeg")
    raw, ctype = ad.process_image(target_norm, raw, ctype)
    return raw, ctype
