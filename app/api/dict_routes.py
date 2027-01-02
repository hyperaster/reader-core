"""API routes for dynamic dictionary catalog, lookup, MDD assets, and management."""
from __future__ import annotations

import email.parser
import email.policy
import json
import re
from pathlib import Path
from typing import Any
from urllib.parse import unquote

from .. import config
from ..reader import dict_engine, dict_importer

_IMPORTED_ID_RE = re.compile(r"^imported:[A-Za-z0-9][A-Za-z0-9._-]{0,120}$")


def _parse_json(body: bytes) -> dict[str, Any]:
    if not body:
        raise ValueError("请求内容不能为空")
    try:
        data = json.loads(body.decode("utf-8"))
    except Exception as exc:
        raise ValueError(f"JSON 格式错误: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError("JSON 请求体必须是对象")
    return data


def _q1(qs: dict[str, list[str]], key: str, default: str = "") -> str:
    values = qs.get(key)
    return str(values[0]) if values else default


def _parse_target_langs_param(raw_values: list[str] | None) -> list[str] | None:
    if not raw_values:
        return None
    out: list[str] = []
    for raw in raw_values:
        text = str(raw or "").strip()
        if not text:
            continue
        if text.startswith("["):
            try:
                decoded = json.loads(text)
                if isinstance(decoded, list):
                    for item in decoded:
                        val = str(item or "").strip().lower()
                        if val and val not in out:
                            out.append(val)
                    continue
            except ValueError:
                pass
        for part in text.split(","):
            val = part.strip().lower()
            if val and val not in out:
                out.append(val)
    return out or None


def _header_ci(req_headers: dict[str, str], name: str) -> str:
    target = name.lower()
    for key, value in req_headers.items():
        if str(key).lower() == target:
            return str(value or "")
    return ""


def _parse_multipart_form_data(
    content_type: str, body: bytes
) -> tuple[str, bytes, dict[str, str]]:
    """Parse multipart/form-data body returning (filename, file_bytes, fields)."""
    match = re.search(
        r'boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))',
        content_type,
        flags=re.IGNORECASE,
    )
    if not match:
        raise ValueError("multipart/form-data 缺少 boundary")
    boundary = (match.group(1) or match.group(2) or "").strip()
    if not boundary:
        raise ValueError("multipart/form-data boundary 无效")

    delimiter = b"--" + boundary.encode("latin-1")
    chunks = body.split(delimiter)
    if len(chunks) < 2:
        raise ValueError("multipart/form-data 内容为空或格式错误")

    parser = email.parser.BytesParser(policy=email.policy.default)
    fields: dict[str, str] = {}
    file_name = ""
    file_bytes = b""

    for part in chunks[1:]:
        if not part or part.startswith(b"--"):
            continue
        if part.startswith(b"\r\n"):
            part = part[2:]
        elif part.startswith(b"\n"):
            part = part[1:]
        if part.endswith(b"\r\n"):
            part = part[:-2]
        elif part.endswith(b"\n"):
            part = part[:-1]

        sep_idx = part.find(b"\r\n\r\n")
        sep_len = 4
        if sep_idx == -1:
            sep_idx = part.find(b"\n\n")
            sep_len = 2
        if sep_idx == -1:
            continue

        header_bytes = part[:sep_idx]
        payload = part[sep_idx + sep_len :]
        msg = parser.parsebytes(header_bytes + b"\r\n\r\n")
        disp = msg.get("Content-Disposition")
        if disp is None:
            continue
        part_name = ""
        part_filename = ""
        if hasattr(msg, "get_param"):
            part_name = str(
                msg.get_param("name", header="content-disposition") or ""
            ).strip()
            raw_fn = msg.get_param("filename", header="content-disposition")
            if raw_fn is not None:
                part_filename = str(raw_fn).strip()

        if part_filename or part_name == "file":
            if part_filename and not file_name:
                file_name = Path(part_filename.replace("\\", "/")).name
            if not file_bytes and payload:
                file_bytes = payload
        elif part_name:
            fields[part_name] = payload.decode("utf-8", errors="replace").strip()

    return file_name, file_bytes, fields


def _handle_catalog(json_resp, err_resp):
    try:
        return json_resp(dict_engine.get_reader_catalog())
    except Exception as exc:
        return err_resp(f"获取词典目录失败: {exc}", 500)


def _handle_lookup(qs: dict[str, list[str]], json_resp, err_resp):
    word = _q1(qs, "word").strip()
    if not word:
        return err_resp("word 不能为空", 400)
    if len(word) > 80:
        return err_resp("word 长度不能超过 80 个字符", 400)

    raw_source_lang = _q1(qs, "source_lang").strip() or _q1(qs, "lang", "auto").strip()
    source_lang = (raw_source_lang or "auto").lower()
    target_langs = _parse_target_langs_param(qs.get("target_langs"))

    candidates: list[str] = []
    raw_candidates = _q1(qs, "candidates")
    if raw_candidates:
        for part in raw_candidates.split(","):
            candidate = part.strip()
            if candidate:
                candidates.append(candidate)
            if len(candidates) >= 24:
                break

    phrase_window = _q1(qs, "phrase_window")[:200]
    raw_offset = _q1(qs, "phrase_offset").strip()
    try:
        phrase_offset = int(raw_offset) if raw_offset else -1
    except ValueError:
        phrase_offset = -1

    sentence = _q1(qs, "sentence")[:500]
    raw_sent_offset = _q1(qs, "sentence_offset").strip()
    try:
        sentence_offset = int(raw_sent_offset) if raw_sent_offset else -1
    except ValueError:
        sentence_offset = -1
    ruby_reading = _q1(qs, "ruby").strip()[:80]

    try:
        result = dict_engine.lookup(
            word,
            source_lang,
            candidates,
            phrase_window=phrase_window,
            phrase_offset=phrase_offset,
            source_lang=source_lang,
            target_langs=target_langs,
            sentence=sentence,
            sentence_offset=sentence_offset,
            ruby_reading=ruby_reading,
        )
    except ValueError as exc:
        return err_resp(str(exc), 400)
    except Exception as exc:
        return err_resp(f"词典查询失败: {exc}", 500)
    return json_resp(result)


def _handle_mdd_asset(dict_id: str, asset_path: str, bin_resp, err_resp):
    clean_id = str(dict_id or "").strip()
    if not _IMPORTED_ID_RE.fullmatch(clean_id):
        return err_resp("非法的词典 ID", 400)
    clean_asset = str(asset_path or "").replace("\\", "/")
    if not clean_asset or "\x00" in clean_asset:
        return err_resp("非法的资源路径", 400)
    parts = [p for p in clean_asset.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        return err_resp("非法的资源路径", 400)

    result = dict_importer.read_mdd_asset(
        Path(config.DATA_DIR), clean_id, "/".join(parts)
    )
    if result is None:
        return err_resp("词典媒体资源不存在", 404)
    data, mime = result
    hdrs = {"X-Content-Type-Options": "nosniff"}
    if mime.startswith("image/svg+xml"):
        hdrs["Content-Security-Policy"] = "sandbox"
    return bin_resp(data, mime, cache_max_age=86400, headers=hdrs)


def _handle_import(
    qs: dict[str, list[str]],
    req_headers: dict[str, str],
    body: bytes,
    json_resp,
    err_resp,
):
    if not body:
        return err_resp("上传内容不能为空", 400)

    raw_ctype = _header_ci(req_headers, "content-type")
    ctype = raw_ctype.lower()
    filename = ""
    raw_bytes = b""
    fields: dict[str, str] = {}

    if "multipart/form-data" in ctype:
        try:
            filename, raw_bytes, fields = _parse_multipart_form_data(raw_ctype, body)
        except ValueError as exc:
            return err_resp(str(exc), 400)
    else:
        raw_bytes = body

    if not filename:
        filename = (
            _q1(qs, "filename").strip()
            or unquote(_header_ci(req_headers, "x-filename")).strip()
        )
    if not filename:
        return err_resp("缺少上传文件名 filename", 400)
    if not raw_bytes:
        return err_resp("上传的词典文件内容为空", 400)

    source_lang = (
        fields.get("source_lang")
        or _q1(qs, "source_lang")
        or ""
    ).strip()
    custom_name = (
        fields.get("custom_name")
        or fields.get("name")
        or _q1(qs, "custom_name")
        or _q1(qs, "name")
        or ""
    ).strip()

    raw_targets: list[str] = []
    if fields.get("target_langs"):
        raw_targets.append(fields["target_langs"])
    elif qs.get("target_langs"):
        raw_targets.extend(qs["target_langs"])
    target_langs = _parse_target_langs_param(raw_targets)

    try:
        res = dict_engine.import_local_dict(
            filename,
            raw_bytes,
            source_lang=source_lang,
            target_langs=target_langs,
            custom_name=custom_name,
        )
    except ValueError as exc:
        return err_resp(str(exc), 400)
    except Exception as exc:
        return err_resp(f"导入词典失败: {exc}", 500)
    return json_resp({"ok": True, **res})


def _handle_admin(
    method: str,
    path: str,
    qs: dict[str, list[str]],
    req_headers: dict[str, str],
    body: bytes,
    json_resp,
    err_resp,
):
    if method == "GET" and path in ("/api/admin/dict/registry", "/api/admin/dict/status"):
        return json_resp({"ok": True, **dict_engine.get_registry()})

    if method == "POST" and path == "/api/admin/dict/refresh-catalog":
        try:
            res = dict_engine.refresh_catalog()
        except Exception as exc:
            return err_resp(f"刷新词典目录失败: {exc}", 502)
        return json_resp({"ok": True, **res})

    if method == "POST" and path in ("/api/admin/dict/install", "/api/admin/dict/download"):
        try:
            data = _parse_json(body)
        except ValueError as exc:
            return err_resp(str(exc), 400)

        target: Any = None
        if data.get("all") is True:
            target = "all"
        elif "ids" in data and data["ids"] is not None:
            target = data["ids"]
        elif data.get("dict_id"):
            target = str(data["dict_id"]).strip()
        elif data.get("id"):
            target = str(data["id"]).strip()
        elif data.get("lang"):
            target = str(data["lang"]).strip()
        else:
            return err_resp("请指定 dict_id 或 ids", 400)

        try:
            res = dict_engine.trigger_install(target)
        except ValueError as exc:
            return err_resp(str(exc), 400)
        except Exception as exc:
            return err_resp(f"启动词典安装失败: {exc}", 500)
        return json_resp({"ok": True, **res})

    if method == "POST" and path == "/api/admin/dict/import":
        return _handle_import(qs, req_headers, body, json_resp, err_resp)

    if method == "POST" and path == "/api/admin/dict/scan-imports":
        try:
            res = dict_engine.scan_local_imports()
        except ValueError as exc:
            return err_resp(str(exc), 400)
        except Exception as exc:
            return err_resp(f"扫描导入目录失败: {exc}", 500)
        return json_resp({"ok": True, **res})

    match = re.fullmatch(r"/api/admin/dict/([^/]+)", path)
    if match:
        dict_id = unquote(match.group(1)).strip()
        if method == "PATCH":
            try:
                data = _parse_json(body)
                res = dict_engine.update_dict_config(dict_id, data)
            except FileNotFoundError as exc:
                return err_resp(str(exc), 404)
            except ValueError as exc:
                return err_resp(str(exc), 400)
            except Exception as exc:
                return err_resp(f"更新词典配置失败: {exc}", 500)
            return json_resp({"ok": True, **res})

        if method == "DELETE":
            try:
                res = dict_engine.delete_dict_pack(dict_id)
            except FileNotFoundError as exc:
                return err_resp(str(exc), 404)
            except ValueError as exc:
                return err_resp(str(exc), 400)
            except Exception as exc:
                return err_resp(f"删除词典失败: {exc}", 500)
            return json_resp({"ok": True, **res})

    return None


def handle_dict_routes(
    method: str,
    path: str,
    qs: dict[str, list[str]],
    req_headers: dict[str, str],
    body: bytes,
    user: dict,
) -> "ApiResponse | None":
    from .router import bin_resp, err_resp, json_resp

    method = str(method or "").upper()
    path = str(path or "/").rstrip("/") or "/"

    if method == "GET" and path == "/api/reader/dict/catalog":
        return _handle_catalog(json_resp, err_resp)
    if method == "GET" and path == "/api/reader/dict/lookup":
        return _handle_lookup(qs, json_resp, err_resp)
    mdd_match = re.fullmatch(r"/api/reader/dict/mdd/([^/]+)/(.+)", path)
    if method == "GET" and mdd_match:
        dict_id = unquote(mdd_match.group(1))
        asset_path = unquote(mdd_match.group(2))
        return _handle_mdd_asset(dict_id, asset_path, bin_resp, err_resp)

    if path.startswith("/api/admin/dict"):
        if not isinstance(user, dict) or not user.get("is_admin"):
            return err_resp("仅管理员可执行此操作", 403)
        return _handle_admin(
            method, path, qs, req_headers, body, json_resp, err_resp
        )
    return None
